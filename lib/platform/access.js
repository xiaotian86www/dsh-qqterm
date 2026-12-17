/** 唯一白名单用户判定：owner 去空白后非空，且身份完全一致；缺失或不匹配一律拒绝。 */
export function isOwner(owner, openid) {
    const trimmed = owner.trim();
    return trimmed !== '' && openid === trimmed;
}
//# sourceMappingURL=access.js.map