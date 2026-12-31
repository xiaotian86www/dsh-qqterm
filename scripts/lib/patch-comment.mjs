const GENERATED_COMMENT = /^# \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\s*$/;
const ARTIFACT_COMMENT = /^# dsh-qqterm-.+\.tgz\s*$/;
const LEGACY_COMMENT = /^# deploy reload trigger\b.*$/;

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/**
 * HMR compares the patch text, so a semantic no-op can request recomposition without changing plugin configuration.
 */
export function writeReloadComment(source, artifactName) {
  const lines = source.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const legacyKept = lines.filter(
    (line) => !LEGACY_COMMENT.test(line) && !(indentOf(line) === 0 && ARTIFACT_COMMENT.test(line.trim())),
  );
  const comment = '# ' + artifactName;
  const start = legacyKept.findIndex((line) => /^\s*-\s+id:\s*['"]?qqterm['"]?\s*(?:#.*)?$/.test(line));
  if (start === -1) {
    const kept = legacyKept.slice();
    while (kept.length > 0) {
      const last = kept[kept.length - 1].trim();
      if (!ARTIFACT_COMMENT.test(last) && !GENERATED_COMMENT.test(last)) break;
      kept.pop();
    }
    return kept.length === 0 ? comment + '\n' : kept.join('\n') + '\n' + comment + '\n';
  }
  const entryIndent = indentOf(legacyKept[start]);
  let end = start + 1;
  while (end < legacyKept.length) {
    if (legacyKept[end].trim() !== '' && indentOf(legacyKept[end]) <= entryIndent) break;
    end += 1;
  }
  let configIndent;
  for (let index = start + 1; index < end; index += 1) {
    if (/^\s*config:\s*(?:#.*)?$/.test(legacyKept[index])) {
      configIndent = indentOf(legacyKept[index]);
      break;
    }
  }
  const indent = ' '.repeat((configIndent ?? entryIndent + 2) + 2);
  const kept = legacyKept.filter((line, index) => {
    if (index <= start || index >= end) return true;
    const trimmed = line.trim();
    const owned = GENERATED_COMMENT.test(trimmed) || ARTIFACT_COMMENT.test(trimmed);
    return !(owned && indentOf(line) === indent.length);
  });
  const removed = legacyKept.length - kept.length;
  let insertAt = end - removed;
  while (insertAt > start + 1 && kept[insertAt - 1].trim() === '') insertAt -= 1;
  kept.splice(insertAt, 0, indent + comment);
  return kept.join('\n') + '\n';
}
