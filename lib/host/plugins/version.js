export function pickLatestVersion(versions) {
    const usable = versions.filter((item) => item.bundle && item.incompatible === undefined && item.deprecated === undefined);
    return usable.find((item) => item.tags.includes('latest'))
        ?? usable.find((item) => !item.prerelease)
        ?? usable[0];
}
//# sourceMappingURL=version.js.map