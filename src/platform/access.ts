export function isOwner(owner: string, openid: string | undefined): boolean {
  const trimmed = owner.trim();
  return trimmed !== '' && openid === trimmed;
}
