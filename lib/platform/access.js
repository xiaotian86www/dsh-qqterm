export function isOwner(owner, openid) {
    const trimmed = owner.trim();
    return trimmed !== '' && openid === trimmed;
}
//# sourceMappingURL=access.js.map