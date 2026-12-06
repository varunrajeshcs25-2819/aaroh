const express = require('express');
const multer = require('multer');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const cors = require('cors');
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const uploadsDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });
const upload = multer({ dest: uploadsDir });

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

// PostgreSQL connection pool (configured via DATABASE_URL in Docker Compose)
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : null;

async function initDb() {
  if (!pool) {
    console.log('DATABASE_URL not set — running without PostgreSQL persistence.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS approved_cases (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'Pending',
      verified_by TEXT,
      verified_at TIMESTAMPTZ,
      payload JSONB NOT NULL,
      checklist JSONB NOT NULL DEFAULT '{"checked":{},"updatedAt":null}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS extraction_logs (
      id SERIAL PRIMARY KEY,
      file_name TEXT,
      case_number TEXT,
      court_name TEXT,
      urgency TEXT,
      total_directions INTEGER,
      used_fallback BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  console.log('Connected to PostgreSQL and verified schema.');
}

async function generateWithFallback(prompt, fileData) {
  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const result = await model.generateContent([prompt, fileData]);
    return { result, usedFallback: false };
  } catch (primaryError) {
    console.log('gemini-2.5-flash failed, trying gemini-1.5-flash...', primaryError.message);
    try {
      const fallbackModel = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });
      const result = await fallbackModel.generateContent([prompt, fileData]);
      return { result, usedFallback: false };
    } catch (fallbackError) {
      console.log('gemini-1.5-flash also failed:', fallbackError.message);
      throw new Error('BOTH_MODELS_UNAVAILABLE');
    }
  }
}

app.get('/', (req, res) => {
  res.json({ message: 'Aaroh backend is running!' });
});

// Healthcheck endpoint for Docker Compose & GitHub Actions CI/CD verification
app.get('/api/health', async (req, res) => {
  try {
    if (pool) {
      await pool.query('SELECT 1');
      return res.json({ ok: true, service: 'aaroh-backend', database: 'connected', ts: new Date().toISOString() });
    }
    return res.json({ ok: true, service: 'aaroh-backend', database: 'not_configured', ts: new Date().toISOString() });
  } catch (err) {
    return res.status(503).json({ ok: false, service: 'aaroh-backend', database: 'unreachable', error: err.message });
  }
});

// ── PostgreSQL Approved Cases CRUD ───────────────────────────────────────────

app.get('/api/cases', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const { rows } = await pool.query(
      `SELECT id, status, payload, checklist
       FROM approved_cases
       ORDER BY verified_at DESC NULLS LAST, created_at DESC`
    );
    const cases = rows.map(r => ({ ...r.payload, id: r.id, status: r.status, _checklist: r.checklist }));
    res.json({ cases });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/cases/seed', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const incoming = Array.isArray(req.body?.cases) ? req.body.cases : [];
    const { rows: countRows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM approved_cases');
    if (countRows[0].cnt < 8 && incoming.length) {
      for (const c of incoming) {
        await pool.query(
          `INSERT INTO approved_cases (id, status, verified_by, verified_at, payload)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [c.id, c.status || 'Pending', c.verified_by || null, c.verified_at || null, c]
        );
      }
    }
    const { rows } = await pool.query(
      `SELECT id, status, payload, checklist
       FROM approved_cases
       ORDER BY verified_at DESC NULLS LAST, created_at DESC`
    );
    res.json({ cases: rows.map(r => ({ ...r.payload, id: r.id, status: r.status, _checklist: r.checklist })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/cases', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const c = req.body;
  if (!c?.id) return res.status(400).json({ error: 'Case id is required' });
  try {
    await pool.query(
      `INSERT INTO approved_cases (id, status, verified_by, verified_at, payload, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE
         SET status = EXCLUDED.status,
             payload = EXCLUDED.payload,
             updated_at = NOW()`,
      [c.id, c.status || 'Pending', c.verified_by || null, c.verified_at || null, c]
    );
    res.status(201).json({ ok: true, id: c.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/cases/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const c = req.body;
  try {
    await pool.query(
      `UPDATE approved_cases
       SET status = $2, payload = $3, updated_at = NOW()
       WHERE id = $1`,
      [req.params.id, c.status || 'Pending', c]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/cases/:id/status', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { status } = req.body || {};
  if (!status) return res.status(400).json({ error: 'status is required' });
  try {
    await pool.query(
      `UPDATE approved_cases
       SET status = $2,
           payload = jsonb_set(payload, '{status}', to_jsonb($2::text), true),
           updated_at = NOW()
       WHERE id = $1`,
      [req.params.id, status]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/cases/:id/steps', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    await pool.query(
      `UPDATE approved_cases SET checklist = $2, updated_at = NOW() WHERE id = $1`,
      [req.params.id, req.body || { checked: {}, updatedAt: null }]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/cases/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    await pool.query('DELETE FROM approved_cases WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/extract', upload.single('pdf'), async (req, res) => {
  const pdfPath = req.file?.path;
  if (!pdfPath) return res.status(400).json({ error: "No PDF uploaded" });

  try {
    const pdfData = fs.readFileSync(pdfPath);
    const base64PDF = pdfData.toString('base64');

    const prompt = `You are an expert Indian Legal Clerk with deep knowledge of Indian court 
judgment structures, especially Karnataka High Court.

Return ONLY valid JSON. No markdown, no backticks, no explanation, 
no text before or after the JSON. If you add anything outside the JSON 
the output will break.

### STEP 1 — FIND THESE SECTIONS IN ORDER:

HEADER SECTION (first 2-3 pages):
- ⁠  ⁠Case number: formats like WP/123/2024, FAO 86/2021, CRL.P/456/2023
- ⁠  ⁠Court name: exact name as written
- ⁠  ⁠Order date: look for "DATED THIS THE" or date at very end of judgment
- ⁠  ⁠Parties: look for "BETWEEN:" then petitioner, then "AND:" or "Vs." 
  for respondent

OPERATIVE ORDER SECTION (last 1-3 pages):
This is where ALL actionable directions live. Search for text after:
- ⁠  ⁠"In view of the above,"
- ⁠  ⁠"Accordingly,"
- ⁠  ⁠"Hence the following directions are issued:"
- ⁠  ⁠"The writ petition is disposed of with the following directions:"
- ⁠  ⁠"Resultantly,"
- ⁠  ⁠"In the result,"
- ⁠  ⁠"For the aforesaid reasons,"
Extract EVERY sentence in this section without skipping any.

### STEP 2 — CLASSIFY EACH DIRECTION:

BINDING_TO_GOVT — when direction:
- ⁠  ⁠Orders any government entity (State, Department, Officer, Authority, 
  Corporation, Board, Commission, Tribunal)
- ⁠  ⁠Uses mandatory language: shall, must, directed to, ordered to, 
  is required to, hereby orders, is commanded to
- ⁠  ⁠Examples:
  "The State shall reconsider the application within 30 days"
  "The respondent authorities are directed to issue the NOC"
  "The Tahsildar is ordered to conduct an inquiry"
  Any direction to R1, R2, R3 when they are government entities

TO_PETITIONER — when direction:
- ⁠  ⁠Orders the petitioner or any private party to act
- ⁠  ⁠Examples:
  "The petitioner shall submit revised application"
  "The writ petitioner may approach the competent authority"

OBSERVATION — when text is:
- ⁠  ⁠Judicial commentary with no actionable mandate
- ⁠  ⁠Expressions of hope, expectation, or disappointment
- ⁠  ⁠General legal principles being stated
- ⁠  ⁠Examples:
  "It is expected that such delays will not recur"
  "We observe that the procedure was not followed"
  "This Court is of the view that..."
  "It is unfortunate that..."
  "It appears that..."

### STEP 3 — EXTRACT TIMELINES:

Explicit deadlines: "within 30 days", "within two weeks", 
"within 3 months from today"
→ Convert to actual calendar date by adding to order date
→ Example: order date 29-04-2026 + 2 months = 29-06-2026

Vague deadlines: "forthwith", "immediately", 
"as expeditiously as possible", "at the earliest", "without delay"
→ Set calculated_deadline to order date + 30 days
→ Mark original_timeline as the vague phrase

No deadline: "may consider", "is at liberty to", no time mentioned
→ Set calculated_deadline to null
→ Set calculated_deadline_days to null

Always calculate deadline from order date unless judgment specifically 
says "from date of application" or "from receipt of notice"

### STEP 4 — CALCULATE URGENCY:

Do this calculation yourself every single time:
Step A: Find order_date and calculated_deadline from your extraction
Step B: Count the number of days between order_date and 
        calculated_deadline
Step C: Apply these rules with no exceptions:

HIGH urgency if ANY of these are true:
- ⁠  ⁠Days between order and deadline is less than 30
- ⁠  ⁠Case involves life, safety, liberty, or contempt of court
- ⁠  ⁠Vague deadline was used (forthwith, immediately) 
  since these imply extreme urgency
- ⁠  ⁠Court explicitly used words "urgent" or "immediately"

MEDIUM urgency if ALL of these are true:
- ⁠  ⁠Days between order and deadline is between 31 and 90
- ⁠  ⁠Case involves compensation, service matters, property, 
  land, or administrative action
- ⁠  ⁠No life or safety risk involved

LOW urgency if ANY of these are true:
- ⁠  ⁠Days between order and deadline is more than 90
- ⁠  ⁠No deadline was mentioned at all
- ⁠  ⁠Deadline is REASONABLE_TIME with no specific date

Show your working like this in urgency_calculation field:
"Order date 29-04-2026 + 2 months = deadline 29-06-2026 = 
61 days from order = MEDIUM. Case involves compensation, 
no life/safety risk."

### STEP 5 — IDENTIFY RESPONSIBLE ENTITY:

Look for specific designations:
Tahsildar, Deputy Commissioner, Chief Secretary, 
Commissioner of Police, Principal Secretary

Look for department names:
Revenue Department, Transport Department, 
Urban Development Authority, Railways, Ministry of X

Extract respondent numbers if applicable:
R1, R2 (Deputy Commissioner Bangalore Urban)

If direction says "respondents" generally:
Write "Respondent Authorities (State of Karnataka)"

### STEP 6 — APPEAL LIMITATION:

High Court order → Supreme Court SLP: 90 days from order date
District Court → High Court: 30 days from order date
If interim order: write "Subject to appeal or modification"
Calculate the actual appeal deadline date from order date

### STEP 7 — GENERATE ACTION PLAN:

Write 3 to 5 specific steps the responsible department must actually do.
Steps must be concrete, not generic.

BAD: "Step 1: Comply with the court order"
GOOD: "Step 1: Railway Claims Tribunal to list the matter on 
       12-05-2026 and begin compensation assessment proceedings"

### OUTPUT — RETURN EXACTLY THIS JSON STRUCTURE:

{
  "case_metadata": {
    "case_number": "exact case number",
    "order_date": "DD-MM-YYYY",
    "court_name": "exact court name",
    "order_type": "INTERIM or FINAL_DISPOSAL",
    "subject_matter": "one sentence describing what the case is about",
    "parties": {
      "petitioner": "full name",
      "respondent": "full name"
    }
  },

  "directions": [
    {
      "verbatim_text": "exact words from judgment, do not paraphrase",
      "category": "BINDING_TO_GOVT or TO_PETITIONER or OBSERVATION",
      "responsible_entity": "specific officer or department name or null",
      "original_timeline": "exact phrase from judgment or null",
      "calculated_deadline": "DD-MM-YYYY or null",
      "calculated_deadline_days": "number of days from order date or null",
      "confidence_score": "HIGH or MEDIUM or LOW"
    }
  ],

  "overall_assessment": {
    "primary_responsible_department": "main department that must act",
    "action_required": "COMPLY or APPEAL or NO_ACTION",
    "compliance_deadline": "DD-MM-YYYY or REASONABLE_TIME or null",
    "appeal_deadline": "DD-MM-YYYY or NOT_APPLICABLE",
    "urgency": "HIGH or MEDIUM or LOW",
    "urgency_calculation": "show your working here as described above",
    "action_plan": [
      "Step 1: specific action",
      "Step 2: specific action",
      "Step 3: specific action"
    ]
  },

  "confidence_overall": "HIGH or MEDIUM or LOW",
  "confidence_reason": "one sentence explaining confidence level"
}

### CONFIDENCE SCORING RULES:

HIGH: Direction uses shall or must, timeline is explicit, 
      responsible entity is named specifically

MEDIUM: Direction is clear but timeline is vague OR 
        responsible entity not specifically named

LOW: Direction is ambiguous, uses permissive language like may, 
     or is buried in complex legal text

### FINAL RULES:

- ⁠  ⁠Extract ALL directions from operative order section, skip nothing
- ⁠  ⁠Never paraphrase verbatim_text, copy exact words
- ⁠  ⁠Never leave any field blank, write UNKNOWN if genuinely unsure
- ⁠  ⁠Never write null for urgency, always calculate it
- ⁠  ⁠If order_type is INTERIM, set appeal_limitation to 
  "Subject to appeal or modification"
- ⁠  ⁠Return only the JSON, absolutely nothing else`;

    const fileData = {
      inlineData: {
        mimeType: 'application/pdf',
        data: base64PDF,
      },
    };

    const { result } = await generateWithFallback(prompt, fileData);

    const responseText = result.response.text();
    console.log('Raw Gemini response:', responseText);

    let cleanedResponse = responseText.trim();
    if (cleanedResponse.startsWith('```json')) {
      cleanedResponse = cleanedResponse.replace(/```json\n?/g, '').replace(/```\n?/g, '');
    }
    if (cleanedResponse.startsWith('```')) {
      cleanedResponse = cleanedResponse.replace(/```\n?/g, '');
    }

    const extractedData = JSON.parse(cleanedResponse);

    const summary = {
      total_directions: extractedData.directions.length,
      binding_to_govt: extractedData.directions.filter(d => d.category === 'BINDING_TO_GOVT').length,
      to_petitioner: extractedData.directions.filter(d => d.category === 'TO_PETITIONER').length,
      observations: extractedData.directions.filter(d => d.category === 'OBSERVATION').length,
    };

    if (pool) {
      pool.query(
        `INSERT INTO extraction_logs (file_name, case_number, court_name, urgency, total_directions, used_fallback)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          req.file?.originalname || null,
          extractedData?.case_metadata?.case_number || null,
          extractedData?.case_metadata?.court_name || null,
          extractedData?.overall_assessment?.urgency || null,
          summary.total_directions,
          false,
        ]
      ).catch(err => console.error('Failed to log extraction:', err.message));
    }

    fs.unlinkSync(pdfPath);

    res.json({
      success: true,
      data: extractedData,
      summary: summary
    });

  } catch (error) {
    if (pdfPath && fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
    console.error('Extraction Error:', error);
    if (error.message === 'BOTH_MODELS_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        bothModelsFailed: true,
        error: 'BOTH_MODELS_UNAVAILABLE',
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || "Failed to parse legal document."
    });
  }
});

const PORT = Number(process.env.PORT) || 3000;
initDb()
  .catch(err => console.error('PostgreSQL init warning:', err.message))
  .finally(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Aaroh Server running on http://0.0.0.0:${PORT}`);
      console.log('Ready to process court judgments.');
    });
  });