/**
 * Test-environment switch: when AI_DEV_RELAXED_ACCESS=true, every organization the caller belongs to may use
 * external AI validation and AI Suggested Fix, without the role, assignment, entitlement, consent and
 * contract checks. Tenant isolation is unchanged: the organization and project must still resolve for the
 * caller. It is ignored in production (and rejected at startup there), so a deployed server never opens up.
 */
export function isAiDevAccessRelaxed(
  read: (key: string) => unknown,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  if (nodeEnv === 'production') return false;
  const raw = read('AI_DEV_RELAXED_ACCESS');
  return raw === true || String(raw ?? '').trim().toLowerCase() === 'true';
}
