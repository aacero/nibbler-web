import fs from "node:fs";
import path from "node:path";

export class PathError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function canonicalizeExisting(p) {
  return fs.realpathSync(path.resolve(p));
}

function canonicalizeWithMissingLeaf(targetPath) {
  const abs = path.resolve(targetPath);
  const missing = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return path.join(real, ...missing.reverse());
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw new PathError("BAD_PATH", `Cannot resolve path: ${targetPath}`);
        }
        missing.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw new PathError("BAD_PATH", `Cannot inspect path ${targetPath}: ${err.message}`);
    }
  }
}

function isInside(candidate, root) {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

export class PathGuard {
  constructor({ dataDir, docsDir = null, appSrcDir, engineDirs = [], readOnly = false }) {
    if (!dataDir) throw new Error("dataDir is required");
    fs.mkdirSync(dataDir, { recursive: true });
    this.dataDir = canonicalizeExisting(dataDir);

    if (docsDir) {
      fs.mkdirSync(docsDir, { recursive: true });
      this.docsDir = canonicalizeExisting(docsDir);
    } else {
      const fallback = path.join(this.dataDir, "documents");
      fs.mkdirSync(fallback, { recursive: true });
      this.docsDir = canonicalizeExisting(fallback);
    }

    this.appSrcDir = canonicalizeExisting(appSrcDir);
    this.engineDirs = [];
    for (const dir of engineDirs) {
      if (dir && fs.existsSync(dir)) {
        const real = canonicalizeExisting(dir);
        if (!this.engineDirs.includes(real)) this.engineDirs.push(real);
      }
    }
    this.readOnly = Boolean(readOnly);
  }

  _checkAllowed(rawPath, roots, { allowMissing = false } = {}) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new PathError("BAD_PATH", "Empty path");
    }
    if (rawPath.includes("\0")) {
      throw new PathError("BAD_PATH", "Invalid NUL byte in path");
    }
    const resolved = allowMissing
      ? canonicalizeWithMissingLeaf(rawPath)
      : canonicalizeExisting(rawPath);

    for (const root of roots) {
      if (isInside(resolved, root)) return resolved;
    }
    throw new PathError("OUTSIDE_SANDBOX", `Path escapes allowed directories: ${rawPath}`);
  }

  validateRead(rawPath) {
    const roots = [this.dataDir, this.docsDir, this.appSrcDir, ...this.engineDirs];
    try {
      return this._checkAllowed(rawPath, roots, { allowMissing: false });
    } catch (err) {
      if (err instanceof PathError) throw err;
      if (err && err.code === "ENOENT") {
        // Still verify the parent is inside the sandbox so callers cannot probe arbitrary host paths.
        this._checkAllowed(rawPath, roots, { allowMissing: true });
        throw new PathError("ENOENT", `File not found: ${rawPath}`);
      }
      throw new PathError("BAD_PATH", err.message);
    }
  }

  validateExists(rawPath) {
    const roots = [this.dataDir, this.docsDir, this.appSrcDir, ...this.engineDirs];
    const resolved = this._checkAllowed(rawPath, roots, { allowMissing: true });
    return { resolved, exists: fs.existsSync(resolved) };
  }

  validateWrite(rawPath) {
    if (this.readOnly) {
      throw new PathError("READ_ONLY", "Server is running in read-only mode");
    }
    const roots = [this.dataDir, this.docsDir];
    return this._checkAllowed(rawPath, roots, { allowMissing: true });
  }

  validateEngine(rawPath) {
    const roots = [this.dataDir, ...this.engineDirs];
    const resolved = this._checkAllowed(rawPath, roots, { allowMissing: false });
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      throw new PathError("BAD_PATH", `Engine path is not a regular file: ${rawPath}`);
    }
    return resolved;
  }

  getRootsSummary() {
    return {
      dataDir: this.dataDir,
      docsDir: this.docsDir,
      appSrcDir: this.appSrcDir,
      engineDirs: this.engineDirs,
    };
  }
}
