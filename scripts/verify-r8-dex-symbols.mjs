#!/usr/bin/env node
/**
 * Release APK R8 DEX symbol & @JavascriptInterface retention verifier.
 *
 * Parses required dev.koduki.kucode.* component classes from AndroidManifest.xml and
 * public @JavascriptInterface methods from BootHostBridge.kt, extracts classes*.dex
 * from the target APK into a temporary directory, runs Android SDK `dexdump -a`,
 * correlates per-class annotation blocks with class descriptor blocks, and verifies
 * that R8 retained every component class, bridge method, and runtime annotation.
 *
 * Zero external dependencies (Node.js 22+ standard library only).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_PACKAGE = "dev.koduki.kucode";
const DEFAULT_MANIFEST_REL = "android/app/src/main/AndroidManifest.xml";
const DEFAULT_BOOT_BRIDGE_REL = "android/app/src/main/java/dev/koduki/kucode/BootHostBridge.kt";

export function toDexDescriptor(className) {
  const s = String(className || "").trim();
  if (!s) return "";
  if (s.startsWith("L") && s.endsWith(";")) return s;
  return `L${s.replace(/\./g, "/")};`;
}

export function parseRequiredManifestClasses(manifestXml) {
  const xml = String(manifestXml || "").replace(/<!--[\s\S]*?-->/g, " ");
  const manifestTagMatch = xml.match(/<manifest\b([^>]*)>/i);
  let pkg = DEFAULT_PACKAGE;
  if (manifestTagMatch) {
    const pkgMatch = manifestTagMatch[1].match(/\bpackage\s*=\s*(?:"([^"]+)"|'([^']+)')/);
    const extracted = pkgMatch ? (pkgMatch[1] || pkgMatch[2] || "").trim() : "";
    if (extracted) pkg = extracted;
  }

  const classes = [];
  const seen = new Set();
  const componentRe = /<(application|activity|provider|service)\b([^>]*)>/gi;
  let match;
  while ((match = componentRe.exec(xml)) !== null) {
    const attrs = match[2] || "";
    const nameMatch = attrs.match(/\bandroid:name\s*=\s*(?:"([^"]+)"|'([^']+)')/);
    if (!nameMatch) continue;
    const rawName = (nameMatch[1] || nameMatch[2] || "").trim();
    if (!rawName) continue;

    let resolved;
    if (rawName.startsWith(".")) {
      resolved = `${pkg}${rawName}`;
    } else if (!rawName.includes(".")) {
      resolved = `${pkg}.${rawName}`;
    } else {
      resolved = rawName;
    }

    if (resolved.startsWith(`${DEFAULT_PACKAGE}.`) && !seen.has(resolved)) {
      seen.add(resolved);
      classes.push(resolved);
    }
  }
  return classes;
}

function stripKotlinComments(source) {
  const src = String(source || "");
  let out = "";
  let i = 0;
  let blockDepth = 0;
  let inRawString = false;
  let inString = false;
  let inChar = false;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        if (blockDepth === 0) out += " ";
        i += 2;
      } else {
        if (ch === "\n") out += "\n";
        i += 1;
      }
      continue;
    }

    if (inRawString) {
      if (src.startsWith('"""', i)) {
        out += '""';
        inRawString = false;
        i += 3;
      } else {
        if (ch === "\n") out += "\n";
        i += 1;
      }
      continue;
    }

    if (inString) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
      } else if (ch === '"') {
        out += '"';
        inString = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inChar) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
      } else if (ch === "'") {
        out += "'";
        inChar = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (src.startsWith('"""', i)) {
      inRawString = true;
      out += '"""';
      i += 3;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inChar = true;
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

export function parseBootHostBridgeJavascriptMethods(kotlinSource) {
  const clean = stripKotlinComments(kotlinSource);
  const methods = [];
  const seen = new Set();

  const annotRe = /@(?:android\.webkit\.)?JavascriptInterface\b/g;
  const modifiers = new Set([
    "public",
    "internal",
    "protected",
    "private",
    "open",
    "override",
    "final",
    "suspend",
    "inline",
    "operator",
    "infix",
    "tailrec",
    "external",
    "actual",
    "expect",
  ]);

  let match;
  while ((match = annotRe.exec(clean)) !== null) {
    let idx = match.index + match[0].length;
    let isNonPublic = false;

    while (idx < clean.length) {
      while (idx < clean.length && /\s/.test(clean[idx])) idx += 1;
      if (idx >= clean.length) break;

      if (clean[idx] === "@") {
        idx += 1;
        while (idx < clean.length && /[A-Za-z0-9_.]/.test(clean[idx])) idx += 1;
        while (idx < clean.length && /\s/.test(clean[idx])) idx += 1;
        if (clean[idx] === "(") {
          let depth = 0;
          while (idx < clean.length) {
            if (clean[idx] === "(") depth += 1;
            else if (clean[idx] === ")") {
              depth -= 1;
              if (depth === 0) {
                idx += 1;
                break;
              }
            }
            idx += 1;
          }
        }
        continue;
      }

      const wordMatch = clean.slice(idx).match(/^[A-Za-z_][A-Za-z0-9_]*/);
      if (!wordMatch) break;
      const word = wordMatch[0];
      if (word === "fun") {
        idx += 3;
        while (idx < clean.length && /\s/.test(clean[idx])) idx += 1;
        if (clean[idx] === "<") {
          let depth = 0;
          while (idx < clean.length) {
            if (clean[idx] === "<") depth += 1;
            else if (clean[idx] === ">") {
              depth -= 1;
              if (depth === 0) {
                idx += 1;
                break;
              }
            }
            idx += 1;
          }
          while (idx < clean.length && /\s/.test(clean[idx])) idx += 1;
        }
        const fnNameMatch = clean.slice(idx).match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
        if (fnNameMatch && !isNonPublic) {
          const fnName = fnNameMatch[1];
          if (!seen.has(fnName)) {
            seen.add(fnName);
            methods.push(fnName);
          }
        }
        break;
      }
      if (modifiers.has(word)) {
        if (word === "private" || word === "protected") isNonPublic = true;
        idx += word.length;
        continue;
      }
      break;
    }
  }
  return methods;
}

function createDexdumpParser() {
  let dexFileIdx = 0;
  let mode = null; // 'annotations' | 'class' | null
  let currentClassIdx = null;
  let currentDescriptor = null;
  let inMethods = false;
  let currentAnnotMethod = null;
  let currentMemberMethod = null;

  const pendingAnnotationsByKey = new Map(); // `${dexFileIdx}:${classIdx}` -> Set<string>
  const resolvedDescriptorByKey = new Map(); // `${dexFileIdx}:${classIdx}` -> descriptor
  const classesByDescriptor = new Map(); // descriptor -> { methods: Set<string>, jsAnnotatedMethods: Set<string> }

  function getOrCreateClass(descriptor) {
    let entry = classesByDescriptor.get(descriptor);
    if (!entry) {
      entry = { methods: new Set(), jsAnnotatedMethods: new Set() };
      classesByDescriptor.set(descriptor, entry);
    }
    return entry;
  }

  function getPendingSet(key) {
    let set = pendingAnnotationsByKey.get(key);
    if (!set) {
      set = new Set();
      pendingAnnotationsByKey.set(key, set);
    }
    return set;
  }

  function feedLine(rawLine) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (/^Processing\s+'/.test(line)) {
      dexFileIdx += 1;
      mode = null;
      currentClassIdx = null;
      currentDescriptor = null;
      inMethods = false;
      currentAnnotMethod = null;
      currentMemberMethod = null;
      return;
    }

    const annotBlockMatch = line.match(/^Class\s+#(\d+)\s+annotations:/);
    if (annotBlockMatch) {
      const idx = Number(annotBlockMatch[1]);
      if (resolvedDescriptorByKey.has(`${dexFileIdx}:${idx}`)) {
        dexFileIdx += 1;
      }
      mode = "annotations";
      currentClassIdx = idx;
      currentDescriptor = null;
      inMethods = false;
      currentAnnotMethod = null;
      currentMemberMethod = null;
      return;
    }

    const classBlockMatch = line.match(/^Class\s+#(\d+)\s+-/);
    if (classBlockMatch) {
      const idx = Number(classBlockMatch[1]);
      if (resolvedDescriptorByKey.has(`${dexFileIdx}:${idx}`)) {
        dexFileIdx += 1;
      }
      mode = "class";
      currentClassIdx = idx;
      currentDescriptor = null;
      inMethods = false;
      currentAnnotMethod = null;
      currentMemberMethod = null;
      return;
    }

    if (mode === "annotations" && currentClassIdx !== null) {
      const methodAnnotMatch = line.match(/^Annotations on method #\d+\s+'([^']+)'/);
      if (methodAnnotMatch) {
        currentAnnotMethod = methodAnnotMatch[1];
        return;
      }
      if (/^Annotations on\s+/.test(line)) {
        currentAnnotMethod = null;
        return;
      }
      if (currentAnnotMethod && /VISIBILITY_RUNTIME\s+Landroid\/webkit\/JavascriptInterface;/.test(line)) {
        getPendingSet(`${dexFileIdx}:${currentClassIdx}`).add(currentAnnotMethod);
      }
      return;
    }

    if (mode === "class" && currentClassIdx !== null) {
      const descMatch = line.match(/^\s*Class descriptor\s*:\s*'([^']+)'/);
      if (descMatch) {
        currentDescriptor = descMatch[1];
        const entry = getOrCreateClass(currentDescriptor);
        const key = `${dexFileIdx}:${currentClassIdx}`;
        resolvedDescriptorByKey.set(key, currentDescriptor);
        const pending = pendingAnnotationsByKey.get(key);
        if (pending) {
          for (const m of pending) {
            entry.jsAnnotatedMethods.add(m);
          }
        }
        return;
      }

      if (/^\s*(?:Direct|Virtual)\s+methods\s*-/.test(line)) {
        inMethods = true;
        currentMemberMethod = null;
        return;
      }
      if (/^\s*(?:Interfaces|Static fields|Instance fields|source_file_idx)\b/.test(line)) {
        inMethods = false;
        currentMemberMethod = null;
        return;
      }

      if (inMethods && currentDescriptor) {
        const nameMatch = line.match(/^\s*name\s*:\s*'([^']+)'/);
        if (nameMatch) {
          currentMemberMethod = nameMatch[1];
          getOrCreateClass(currentDescriptor).methods.add(currentMemberMethod);
          return;
        }
        const inlineAnnotMatch = line.match(/^\s*Annotations on method #\d+\s+'([^']+)'/);
        if (inlineAnnotMatch) {
          currentMemberMethod = inlineAnnotMatch[1];
          return;
        }
        if (currentMemberMethod && /VISIBILITY_RUNTIME\s+Landroid\/webkit\/JavascriptInterface;/.test(line)) {
          getOrCreateClass(currentDescriptor).jsAnnotatedMethods.add(currentMemberMethod);
        }
      }
    }
  }

  return {
    feedLine,
    finish() {
      return classesByDescriptor;
    },
  };
}

function validateAgainstClasses(classesByDescriptor, requirements = {}) {
  const reqManifest =
    requirements.manifestClasses ?? requirements.requiredClasses ?? requirements.classes ?? [];
  const bootBridgeRaw = requirements.bootBridgeClass ?? `${DEFAULT_PACKAGE}.BootHostBridge`;
  const reqMethods =
    requirements.bootBridgeMethods ??
    requirements.javascriptMethods ??
    requirements.javascriptInterfaceMethods ??
    requirements.methods ??
    [];

  const missingManifest = [];
  const checkedManifest = [];
  for (const rawCls of reqManifest) {
    const desc = toDexDescriptor(rawCls);
    if (!desc) continue;
    checkedManifest.push(desc);
    if (!classesByDescriptor.has(desc)) {
      missingManifest.push(`${rawCls} (${desc})`);
    }
  }

  const hasExplicitBridgeCheck =
    Boolean(requirements.bootBridgeClass) ||
    reqMethods.length > 0 ||
    reqManifest.length === 0;
  const bootBridgeDesc = toDexDescriptor(bootBridgeRaw);
  const bootEntry = classesByDescriptor.get(bootBridgeDesc);
  const missingMethods = [];
  const missingAnnotations = [];
  const checkedMethods = [];

  if (!bootEntry) {
    if (hasExplicitBridgeCheck && requirements.bootBridgeClass !== null) {
      const details = [];
      if (missingManifest.length > 0) details.push(`Missing Manifest class(es): ${missingManifest.join(", ")}`);
      details.push(`Missing BootHostBridge class in DEX: ${bootBridgeDesc}`);
      throw new Error(`R8 DEX symbol verification failed:\n- ${details.join("\n- ")}`);
    }
  } else {
    for (const m of reqMethods) {
      const methodName = String(m || "").trim();
      if (!methodName) continue;
      checkedMethods.push(methodName);
      if (!bootEntry.methods.has(methodName)) {
        missingMethods.push(methodName);
      } else if (!bootEntry.jsAnnotatedMethods.has(methodName)) {
        missingAnnotations.push(methodName);
      }
    }
  }

  const failures = [];
  if (missingManifest.length > 0) {
    failures.push(`Missing Manifest component class(es) in DEX: ${missingManifest.join(", ")}`);
  }
  if (missingMethods.length > 0) {
    failures.push(`Missing method(s) in ${bootBridgeDesc}: ${missingMethods.join(", ")}`);
  }
  if (missingAnnotations.length > 0) {
    failures.push(
      `Missing @JavascriptInterface runtime annotation on ${bootBridgeDesc} method(s): ${missingAnnotations.join(", ")}`
    );
  }
  if (failures.length > 0) {
    throw new Error(`R8 DEX symbol verification failed:\n- ${failures.join("\n- ")}`);
  }

  return {
    ok: true,
    totalDexClasses: classesByDescriptor.size,
    checkedManifestClasses: checkedManifest,
    bootBridgeClass: bootBridgeDesc,
    checkedBootBridgeMethods: checkedMethods,
  };
}

export function verifyDexdumpText(dexdumpOutput, requirements = {}) {
  const parser = createDexdumpParser();
  const lines = String(dexdumpOutput || "").split("\n");
  for (const line of lines) {
    parser.feedLine(line);
  }
  return validateAgainstClasses(parser.finish(), requirements);
}

function compareBuildToolVersionsDesc(a, b) {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return vb - va;
  }
  return b.localeCompare(a);
}

function resolveDexdumpBinary(explicitBin) {
  if (explicitBin) {
    const resolved = path.resolve(explicitBin);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --dexdump binary does not exist: ${resolved}`);
    }
    return resolved;
  }

  for (const sdkEnv of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT]) {
    if (!sdkEnv) continue;
    const btDir = path.join(sdkEnv, "build-tools");
    if (!fs.existsSync(btDir)) continue;
    try {
      const dirs = fs
        .readdirSync(btDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort(compareBuildToolVersionsDesc);
      for (const ver of dirs) {
        const candidate = path.join(btDir, ver, "dexdump");
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // continue
        }
      }
    } catch {
      // ignore
    }
  }

  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "dexdump");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }

  throw new Error("Android SDK `dexdump` binary not found; pass --dexdump or set ANDROID_HOME");
}

function extractDexEntriesWithNodeZip(apkPath, outDir) {
  const buf = fs.readFileSync(apkPath);
  const minScan = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) return null;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return null; // Zip64: fall back to unzip
  }

  const extracted = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const entryName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!/^classes\d*\.dex$/.test(entryName)) continue;
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      return null;
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      return null;
    }
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compSize > buf.length) return null;
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);

    let outBytes;
    if (method === 0) {
      outBytes = rawSlice;
    } else if (method === 8) {
      outBytes = zlib.inflateRawSync(rawSlice);
    } else {
      return null;
    }

    const dest = path.join(outDir, entryName);
    fs.writeFileSync(dest, outBytes);
    extracted.push(dest);
  }
  return extracted;
}

function extractClassesDexFiles(apkPath, outDir) {
  let dexFiles = extractDexEntriesWithNodeZip(apkPath, outDir);
  if (!dexFiles || dexFiles.length === 0) {
    try {
      execFileSync("unzip", ["-q", "-o", apkPath, "classes*.dex", "-d", outDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // ignore if unzip missing or no matching entries
    }
    dexFiles = fs
      .readdirSync(outDir)
      .filter((name) => /^classes\d*\.dex$/.test(name))
      .map((name) => path.join(outDir, name));
  }

  dexFiles.sort((a, b) => {
    const na = path.basename(a).match(/^classes(\d*)\.dex$/);
    const nb = path.basename(b).match(/^classes(\d*)\.dex$/);
    const ia = na && na[1] ? Number(na[1]) : 1;
    const ib = nb && nb[1] ? Number(nb[1]) : 1;
    return ia - ib;
  });
  return dexFiles;
}

function streamDexdumpIntoParser(dexdumpBin, dexFile, parser) {
  return new Promise((resolve, reject) => {
    const child = spawn(dexdumpBin, ["-a", dexFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let remainder = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const combined = remainder + chunk;
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        parser.feedLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (remainder) {
        parser.feedLine(remainder);
        remainder = "";
      }
      if (code !== 0) {
        reject(new Error(`dexdump exited ${code} on ${path.basename(dexFile)}: ${stderr.trim()}`));
      } else {
        resolve();
      }
    });
  });
}

const ELF_MACHINE_BY_ARCH = {
  x64: 62,
  arm64: 183,
  ia32: 3,
  arm: 40,
  riscv64: 243,
};

export function isForeignAbiElf(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const hdr = Buffer.alloc(20);
    const bytesRead = fs.readSync(fd, hdr, 0, 20, 0);
    if (bytesRead < 20) {
      return { isElf: false, foreign: false, machine: null };
    }
    if (hdr[0] !== 0x7f || hdr[1] !== 0x45 || hdr[2] !== 0x4c || hdr[3] !== 0x46) {
      return { isElf: false, foreign: false, machine: null };
    }
    const eiData = hdr[5];
    const machine = eiData === 2 ? hdr.readUInt16BE(18) : hdr.readUInt16LE(18);
    const expected = ELF_MACHINE_BY_ARCH[process.arch];
    const foreign = process.platform !== "linux" || (expected !== undefined && machine !== expected);
    return { isElf: true, foreign, machine };
  } catch {
    return { isElf: false, foreign: false, machine: null };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readUleb128(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 5; i += 1) {
    if (pos >= buf.length) {
      throw new Error(`DEX ULEB128 out of bounds at offset ${pos}`);
    }
    const byte = buf[pos];
    pos += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
  }
  throw new Error(`Invalid DEX ULEB128 (>5 bytes) at offset ${offset}`);
}

export function parseDexBuffer(buf, classesByDescriptor = new Map()) {
  if (!Buffer.isBuffer(buf) || buf.length < 112) {
    throw new Error("Invalid DEX buffer: smaller than 112-byte header");
  }
  if (buf[0] !== 0x64 || buf[1] !== 0x65 || buf[2] !== 0x78 || buf[3] !== 0x0a || buf[7] !== 0x00) {
    throw new Error("Invalid DEX magic");
  }
  if (buf.readUInt32LE(40) !== 0x12345678) {
    throw new Error("Unsupported DEX endianness");
  }

  const stringIdsSize = buf.readUInt32LE(56);
  const stringIdsOff = buf.readUInt32LE(60);
  const typeIdsSize = buf.readUInt32LE(64);
  const typeIdsOff = buf.readUInt32LE(68);
  const methodIdsSize = buf.readUInt32LE(88);
  const methodIdsOff = buf.readUInt32LE(92);
  const classDefsSize = buf.readUInt32LE(96);
  const classDefsOff = buf.readUInt32LE(100);

  const stringCache = new Map();
  const getString = (idx) => {
    if (idx < 0 || idx >= stringIdsSize) {
      throw new Error(`DEX string_id index out of range: ${idx}`);
    }
    if (stringCache.has(idx)) return stringCache.get(idx);
    const idOff = stringIdsOff + idx * 4;
    if (idOff + 4 > buf.length) {
      throw new Error(`DEX string_ids entry out of bounds: ${idx}`);
    }
    const dataOff = buf.readUInt32LE(idOff);
    const { nextOffset } = readUleb128(buf, dataOff);
    let end = nextOffset;
    while (end < buf.length && buf[end] !== 0) {
      end += 1;
    }
    if (end >= buf.length && buf[end - 1] !== 0) {
      throw new Error(`Unterminated DEX string at ${dataOff}`);
    }
    const value = buf.subarray(nextOffset, end).toString("utf8");
    stringCache.set(idx, value);
    return value;
  };

  const getType = (idx) => {
    if (idx < 0 || idx >= typeIdsSize) {
      throw new Error(`DEX type_id index out of range: ${idx}`);
    }
    const off = typeIdsOff + idx * 4;
    if (off + 4 > buf.length) {
      throw new Error(`DEX type_ids entry out of bounds: ${idx}`);
    }
    return getString(buf.readUInt32LE(off));
  };

  const getMethodName = (idx) => {
    if (idx < 0 || idx >= methodIdsSize) {
      throw new Error(`DEX method_id index out of range: ${idx}`);
    }
    const off = methodIdsOff + idx * 8;
    if (off + 8 > buf.length) {
      throw new Error(`DEX method_ids entry out of bounds: ${idx}`);
    }
    return getString(buf.readUInt32LE(off + 4));
  };

  const getOrCreateClass = (descriptor) => {
    let entry = classesByDescriptor.get(descriptor);
    if (!entry) {
      entry = { methods: new Set(), jsAnnotatedMethods: new Set() };
      classesByDescriptor.set(descriptor, entry);
    }
    return entry;
  };

  for (let i = 0; i < classDefsSize; i += 1) {
    const base = classDefsOff + i * 32;
    if (base + 32 > buf.length) {
      throw new Error(`DEX class_def entry out of bounds: ${i}`);
    }
    const classIdx = buf.readUInt32LE(base);
    const annotationsOff = buf.readUInt32LE(base + 20);
    const classDataOff = buf.readUInt32LE(base + 24);
    const entry = getOrCreateClass(getType(classIdx));

    if (classDataOff !== 0) {
      let pos = classDataOff;
      const sf = readUleb128(buf, pos);
      pos = sf.nextOffset;
      const inf = readUleb128(buf, pos);
      pos = inf.nextOffset;
      const dm = readUleb128(buf, pos);
      pos = dm.nextOffset;
      const vm = readUleb128(buf, pos);
      pos = vm.nextOffset;

      const totalFields = sf.value + inf.value;
      for (let f = 0; f < totalFields; f += 1) {
        pos = readUleb128(buf, pos).nextOffset;
        pos = readUleb128(buf, pos).nextOffset;
      }

      let methodIdx = 0;
      for (let m = 0; m < dm.value; m += 1) {
        const diff = readUleb128(buf, pos);
        pos = diff.nextOffset;
        methodIdx += diff.value;
        pos = readUleb128(buf, pos).nextOffset; // access_flags
        pos = readUleb128(buf, pos).nextOffset; // code_off
        entry.methods.add(getMethodName(methodIdx));
      }

      methodIdx = 0;
      for (let m = 0; m < vm.value; m += 1) {
        const diff = readUleb128(buf, pos);
        pos = diff.nextOffset;
        methodIdx += diff.value;
        pos = readUleb128(buf, pos).nextOffset; // access_flags
        pos = readUleb128(buf, pos).nextOffset; // code_off
        entry.methods.add(getMethodName(methodIdx));
      }
    }

    if (annotationsOff !== 0) {
      if (annotationsOff + 16 > buf.length) {
        throw new Error(`DEX annotations_directory_item out of bounds at ${annotationsOff}`);
      }
      const fieldsSize = buf.readUInt32LE(annotationsOff + 4);
      const annotatedMethodsSize = buf.readUInt32LE(annotationsOff + 8);
      const methodAnnotsOff = annotationsOff + 16 + fieldsSize * 8;
      for (let m = 0; m < annotatedMethodsSize; m += 1) {
        const mOff = methodAnnotsOff + m * 8;
        if (mOff + 8 > buf.length) {
          throw new Error(`DEX method_annotation out of bounds at ${mOff}`);
        }
        const methodIdx = buf.readUInt32LE(mOff);
        const annSetOff = buf.readUInt32LE(mOff + 4);
        if (annSetOff === 0) continue;
        if (annSetOff + 4 > buf.length) {
          throw new Error(`DEX annotation_set_item out of bounds at ${annSetOff}`);
        }
        const annCount = buf.readUInt32LE(annSetOff);
        for (let a = 0; a < annCount; a += 1) {
          const itemRefOff = annSetOff + 4 + a * 4;
          if (itemRefOff + 4 > buf.length) {
            throw new Error(`DEX annotation_set_item entry out of bounds at ${itemRefOff}`);
          }
          const annItemOff = buf.readUInt32LE(itemRefOff);
          if (annItemOff === 0) continue;
          if (annItemOff + 1 >= buf.length) {
            throw new Error(`DEX annotation_item out of bounds at ${annItemOff}`);
          }
          const visibility = buf[annItemOff];
          const typeIdx = readUleb128(buf, annItemOff + 1).value;
          if (visibility === 0x01 && getType(typeIdx) === "Landroid/webkit/JavascriptInterface;") {
            entry.jsAnnotatedMethods.add(getMethodName(methodIdx));
          }
        }
      }
    }
  }

  return classesByDescriptor;
}

function parseDexFilesInJs(dexFiles) {
  const classesByDescriptor = new Map();
  for (const dexFile of dexFiles) {
    parseDexBuffer(fs.readFileSync(dexFile), classesByDescriptor);
  }
  return classesByDescriptor;
}

export async function verifyApkR8Symbols({
  apkPath,
  manifestPath = DEFAULT_MANIFEST_REL,
  bootBridgePath = DEFAULT_BOOT_BRIDGE_REL,
  dexdumpBin,
} = {}) {
  if (!apkPath) {
    throw new Error("apkPath is required");
  }
  const absApk = path.resolve(apkPath);
  if (!fs.existsSync(absApk) || !fs.statSync(absApk).isFile()) {
    throw new Error(`APK file not found: ${absApk}`);
  }
  const absManifest = path.resolve(manifestPath);
  if (!fs.existsSync(absManifest) || !fs.statSync(absManifest).isFile()) {
    throw new Error(`AndroidManifest.xml not found: ${absManifest}`);
  }
  const absBridge = path.resolve(bootBridgePath);
  if (!fs.existsSync(absBridge) || !fs.statSync(absBridge).isFile()) {
    throw new Error(`BootHostBridge.kt not found: ${absBridge}`);
  }

  const manifestClasses = parseRequiredManifestClasses(fs.readFileSync(absManifest, "utf8"));
  const bootBridgeMethods = parseBootHostBridgeJavascriptMethods(fs.readFileSync(absBridge, "utf8"));
  if (manifestClasses.length === 0) {
    throw new Error(`No ${DEFAULT_PACKAGE}.* component classes found in ${absManifest}`);
  }
  if (bootBridgeMethods.length === 0) {
    throw new Error(`No @JavascriptInterface methods found in ${absBridge}`);
  }

  const resolvedDexdump = resolveDexdumpBinary(dexdumpBin);
  const elfInfo = isForeignAbiElf(resolvedDexdump);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kucode-r8-dex-"));
  try {
    const dexFiles = extractClassesDexFiles(absApk, tmpDir);
    if (dexFiles.length === 0) {
      throw new Error(`No classes*.dex entries found inside APK: ${absApk}`);
    }

    let classesByDescriptor;
    let parserMode = "dexdump";
    if (elfInfo.foreign) {
      classesByDescriptor = parseDexFilesInJs(dexFiles);
      parserMode = "native-dex-fallback";
    } else {
      const parser = createDexdumpParser();
      try {
        for (const dexFile of dexFiles) {
          await streamDexdumpIntoParser(resolvedDexdump, dexFile, parser);
        }
        classesByDescriptor = parser.finish();
      } catch (err) {
        if ((err?.code === "ENOENT" || err?.code === "ENOEXEC") && elfInfo.isElf) {
          classesByDescriptor = parseDexFilesInJs(dexFiles);
          parserMode = "native-dex-fallback";
        } else if (err?.code === "ENOENT" || err?.code === "ENOEXEC") {
          throw new Error(
            `Failed to execute dexdump (${resolvedDexdump}) on ${process.platform}/${process.arch} (${err.code}): ${err.message}`,
            { cause: err }
          );
        } else {
          throw err;
        }
      }
    }
    const result = validateAgainstClasses(classesByDescriptor, {
      manifestClasses,
      bootBridgeClass: `${DEFAULT_PACKAGE}.BootHostBridge`,
      bootBridgeMethods,
    });
    return {
      ...result,
      apkPath: absApk,
      dexdumpBin: resolvedDexdump,
      dexFiles: dexFiles.map((f) => path.basename(f)),
      parserMode,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const USAGE = [
  "Usage: node scripts/verify-r8-dex-symbols.mjs --apk <apkPath> [options]",
  "",
  "Options:",
  "  --apk <path>          Path to APK to inspect (required)",
  `  --manifest <path>     Path to AndroidManifest.xml (default: ${DEFAULT_MANIFEST_REL})`,
  `  --boot-bridge <path>  Path to BootHostBridge.kt (default: ${DEFAULT_BOOT_BRIDGE_REL})`,
  "  --dexdump <path>      Explicit dexdump binary path (default: $ANDROID_HOME/build-tools/*/dexdump or PATH)",
  "  -h, --help            Show this help message",
].join("\n");

function parseCliArgs(argv) {
  const opts = {
    apkPath: null,
    manifestPath: DEFAULT_MANIFEST_REL,
    bootBridgePath: DEFAULT_BOOT_BRIDGE_REL,
    dexdumpBin: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readVal = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--apk" || arg.startsWith("--apk=")) {
      opts.apkPath = readVal("--apk");
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      opts.manifestPath = readVal("--manifest");
    } else if (arg === "--boot-bridge" || arg.startsWith("--boot-bridge=")) {
      opts.bootBridgePath = readVal("--boot-bridge");
    } else if (arg === "--dexdump" || arg.startsWith("--dexdump=")) {
      opts.dexdumpBin = readVal("--dexdump");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    return 1;
  }

  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  if (!opts.apkPath) {
    console.error("Error: --apk <path> is required");
    console.error(USAGE);
    return 1;
  }

  try {
    const summary = await verifyApkR8Symbols({
      apkPath: opts.apkPath,
      manifestPath: opts.manifestPath,
      bootBridgePath: opts.bootBridgePath,
      dexdumpBin: opts.dexdumpBin,
    });
    console.log(
      `[verify-r8-dex-symbols] OK (${summary.dexFiles.join(", ")}): ` +
        `${summary.checkedManifestClasses.length} Manifest classes, ` +
        `${summary.checkedBootBridgeMethods.length} @JavascriptInterface methods retained on ${summary.bootBridgeClass}`
    );
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
