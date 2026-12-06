// Central API helper for Aaroh
// - In local Vite dev (`npm run dev`): defaults to http://localhost:3000
// - In Docker / EC2 production: defaults to '' (same-origin /api/* via Nginx reverse proxy)

export const API_BASE =
  import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? 'http://localhost:3000' : '')

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `Request failed (${res.status})`)
  }
  return res.json()
}

export async function apiSeedCases(seedCases) {
  try {
    const data = await request('/api/cases/seed', {
      method: 'POST',
      body: JSON.stringify({ cases: seedCases }),
    })
    if (Array.isArray(data.cases)) {
      localStorage.setItem('approved_cases', JSON.stringify(data.cases))
    }
    return data.cases
  } catch {
    return null
  }
}

export async function apiFetchCases() {
  try {
    const data = await request('/api/cases')
    if (Array.isArray(data.cases)) {
      localStorage.setItem('approved_cases', JSON.stringify(data.cases))
      return data.cases
    }
  } catch {
    // Graceful fallback to cached localStorage when offline
  }
  return null
}

export async function apiCreateCase(record) {
  try {
    await request('/api/cases', {
      method: 'POST',
      body: JSON.stringify(record),
    })
  } catch {
    // Already cached in localStorage as fallback
  }
}

export async function apiUpdateCase(updatedCase) {
  try {
    await request(`/api/cases/${encodeURIComponent(updatedCase.id)}`, {
      method: 'PUT',
      body: JSON.stringify(updatedCase),
    })
  } catch {
    // Cached locally
  }
}

export async function apiUpdateStatus(id, status) {
  try {
    await request(`/api/cases/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    })
  } catch {
    // Cached locally
  }
}

export async function apiDeleteCase(id) {
  try {
    await request(`/api/cases/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  } catch {
    // Cached locally
  }
}

export async function apiSaveSteps(id, stepsPayload) {
  try {
    await request(`/api/cases/${encodeURIComponent(id)}/steps`, {
      method: 'PUT',
      body: JSON.stringify(stepsPayload),
    })
  } catch {
    // Cached locally
  }
}
