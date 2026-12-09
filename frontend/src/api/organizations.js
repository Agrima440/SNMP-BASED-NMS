async function readList(request, url, label) {
  const response = await request(url);
  const result = await response.json().catch(() => []);
  if (!response.ok) throw new Error(result.error || `${label} request failed (${response.status}).`);
  return result;
}

export function fetchOrganizations(apiFetch, apiBase) {
  return readList(apiFetch, `${apiBase}/api/organizations`, 'Organization');
}

export function fetchOrganizationBranches(apiFetch, apiBase, organizationId) {
  return readList(apiFetch, `${apiBase}/api/organizations/${encodeURIComponent(organizationId)}/branches`, 'Branch');
}
