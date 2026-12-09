export const organizationMapping = { properties: {
  id: { type: 'keyword' }, name: { type: 'keyword' }, normalized_name: { type: 'keyword' },
  status: { type: 'keyword' }, created_at: { type: 'date' }, updated_at: { type: 'date' },
  source: { type: 'keyword' },
} };

export const branchMapping = { properties: {
  id: { type: 'keyword' }, organization_id: { type: 'keyword' }, organization_name: { type: 'keyword' },
  name: { type: 'keyword' }, normalized_name: { type: 'keyword' }, region: { type: 'keyword' }, zone: { type: 'keyword' }, status: { type: 'keyword' },
  created_at: { type: 'date' }, updated_at: { type: 'date' }, source: { type: 'keyword' },
} };

export function normalizedName(value, label) {
  if (typeof value !== 'string') throw Object.assign(new Error(`${label} is required.`), { status: 400 });
  const name = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 120 || /[\u0000-\u001f]/.test(name)) {
    throw Object.assign(new Error(`${label} must contain 1 to 120 printable characters.`), { status: 400 });
  }
  return { name, normalized: name.toLocaleLowerCase('en-US') };
}
