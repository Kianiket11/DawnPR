const positive = value => Number.isSafeInteger(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

// Git paths are slash-separated, never URLs or platform-normalized user input.
export function safeRepositoryPath(path) {
  return typeof path === 'string' && path.isWellFormed() && Buffer.byteLength(path) <= 1024
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\:%?*"<>|∕⁄／＼]/u.test(path)
    && path.split('/').every(part => part && part === part.trim() && !part.endsWith('.')
      && !/^(?:\.git|git~1)$/i.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part));
}

const excludedDirectories = new Set(['test', 'tests', 'spec', 'specs', '__tests__', '__specs__', 'doc', 'docs', 'node_modules']);

export function isSourcePath(path) {
  if (!path.startsWith('src/') || !path.endsWith('.js')) return false;
  const directories = path.split('/');
  const filename = directories.pop();
  return !directories.some(part => part.startsWith('.') || excludedDirectories.has(part.toLowerCase()))
    && !filename.startsWith('.')
    && !filename.split(/[^\p{L}\p{N}]+/u).some(token => /^(?:tests?|specs?)$/i.test(token))
    && !/(?:^|[._-])(?:package|manifest|lock|config)\.js$/i.test(filename);
}

/** Validate normalized per-path observations, not Git output or a proposed patch. */
export function validateRepairChanges(changes, policy = {}) {
  const { allowedPaths, maxChangedFiles, maxChangedLines } = policy;
  const reasons = new Set();
  const files = new Set();
  let addedLines = 0;
  let deletedLines = 0;
  if (!Array.isArray(allowedPaths) || !allowedPaths.every(safeRepositoryPath)
    || !positive(maxChangedFiles) || !positive(maxChangedLines)) reasons.add('INVALID_POLICY');
  const allowed = new Set(Array.isArray(allowedPaths) ? allowedPaths : []);
  for (const change of changes) {
    const { path, kind, added, deleted } = change;
    if (!safeRepositoryPath(path)) reasons.add('UNSAFE_PATH');
    else if (!isSourcePath(path) || !allowed.has(path)) reasons.add('UNAUTHORIZED_FILE');
    if (files.has(path)) reasons.add('INVALID_CHANGE');
    files.add(path);
    if (kind !== 'modified') reasons.add('NOT_MODIFICATION');
    if (change.modeChanged) reasons.add('MODE_CHANGE');
    if (change.binary) reasons.add('BINARY');
    if (change.symlink) reasons.add('SYMLINK');
    if (change.submodule) reasons.add('SUBMODULE');
    if (!count(added) || !count(deleted)) reasons.add('INVALID_CHANGE');
    else {
      addedLines += added;
      deletedLines += deleted;
    }
  }
  const totalChangedLines = addedLines + deletedLines;
  if (!Number.isSafeInteger(totalChangedLines)) reasons.add('INVALID_CHANGE');
  if (!files.size || (!totalChangedLines && !reasons.size)) reasons.add('EMPTY_REPAIR');
  if (files.size > maxChangedFiles) reasons.add('FILE_LIMIT');
  if (totalChangedLines > maxChangedLines) reasons.add('LINE_LIMIT');
  return { approved: !reasons.size, reasons: [...reasons], changedFiles: files.size,
    addedLines, deletedLines, totalChangedLines };
}
