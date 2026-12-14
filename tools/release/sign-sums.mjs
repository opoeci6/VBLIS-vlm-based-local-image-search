// Signs SHA256SUMS.txt of a release, so the app can check an update before it installs it.
//
//   node tools/release/sign-sums.mjs <path/to/SHA256SUMS.txt> [--public-key-file <pem>]
//
// The private key (an Ed25519 key, PKCS#8 PEM) comes from the environment variable VBLIS_UPDATE_SIGNING_KEY,
// the repository secret of that name in the release workflow. It is never printed or written. The signature
// of the file's exact bytes is written next to it as <file>.sig: base64 and a newline.
//
// The new signature is checked at once with the public key that is built into the app
// (UPDATE_PUBLIC_KEY_PEM in app/electron/updates/publicKey.js), so a secret that does not belong to that key
// fails the release here and not on every user's computer. --public-key-file replaces that key, for trying
// the script with a throwaway key pair; the release workflow does not use it.
//
// Node 22, built-in modules only. Exit code 0 when the signature is written and verified, 1 otherwise.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const KEY_VARIABLE = "VBLIS_UPDATE_SIGNING_KEY";
const USAGE = "Usage: node tools/release/sign-sums.mjs <path/to/SHA256SUMS.txt> [--public-key-file <pem>]";

function fail(message) {
  console.error(`sign-sums: ${message}`);
  process.exit(1);
}

function parseArguments(argv) {
  let sumsFile = null;
  let publicKeyFile = null;
  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (argument === "--public-key-file") {
      i += 1;
      if (i >= argv.length) fail(`--public-key-file needs a file name.\n${USAGE}`);
      publicKeyFile = argv[i];
    } else if (argument.startsWith("--")) {
      fail(`unknown option ${argument}.\n${USAGE}`);
    } else if (sumsFile === null) {
      sumsFile = argument;
    } else {
      fail(`one file only.\n${USAGE}`);
    }
  }
  if (sumsFile === null) fail(USAGE);
  return { sumsFile, publicKeyFile };
}

async function builtInPublicKey() {
  // Relative to this script, not to the working directory
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = path.resolve(here, "..", "..", "app", "electron", "updates", "publicKey.js");
  const module = await import(pathToFileURL(file).href);
  return module.UPDATE_PUBLIC_KEY_PEM;
}

function loadPrivateKey() {
  const raw = process.env[KEY_VARIABLE];
  if (!raw || !raw.trim()) fail(`${KEY_VARIABLE} is empty or not set; there is no key to sign with.`);
  // A secret pasted on Windows may carry CRLF; a PEM block with them is still the same key
  const pem = raw.replace(/\r\n?/g, "\n").trim();
  let key;
  try {
    key = crypto.createPrivateKey(pem);
  } catch {
    // Not the error text: it could quote parts of the key
    fail(`${KEY_VARIABLE} is not a private key in PEM form (PKCS#8, -----BEGIN PRIVATE KEY-----).`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    fail(`${KEY_VARIABLE} is a ${key.asymmetricKeyType} key; updates are signed with Ed25519.`);
  }
  return key;
}

async function loadPublicKey(publicKeyFile) {
  let pem;
  if (publicKeyFile !== null) {
    try {
      pem = fs.readFileSync(publicKeyFile, "utf8");
    } catch (error) {
      fail(`cannot read the public key file ${publicKeyFile}: ${error.code ?? error.message}`);
    }
  } else {
    try {
      pem = await builtInPublicKey();
    } catch (error) {
      fail(`cannot read UPDATE_PUBLIC_KEY_PEM from app/electron/updates/publicKey.js: ${error.message}`);
    }
  }
  if (typeof pem !== "string" || !pem.trim()) {
    fail("there is no public key (UPDATE_PUBLIC_KEY_PEM is null or empty): the app could not check any signature, so nothing is signed.");
  }
  let key;
  try {
    key = crypto.createPublicKey(pem);
  } catch {
    fail("the public key is not a valid PEM public key.");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    fail(`the public key is a ${key.asymmetricKeyType} key, not Ed25519.`);
  }
  return key;
}

const { sumsFile, publicKeyFile } = parseArguments(process.argv.slice(2));

let bytes;
try {
  bytes = fs.readFileSync(sumsFile);
} catch (error) {
  fail(`cannot read ${sumsFile}: ${error.code ?? error.message}`);
}
if (bytes.length === 0) fail(`${sumsFile} is empty.`);

const privateKey = loadPrivateKey();
const publicKey = await loadPublicKey(publicKeyFile);

// The exact bytes of the file, as it is uploaded: the app checks the signature against the downloaded bytes
const signature = crypto.sign(null, bytes, privateKey);
if (!crypto.verify(null, bytes, publicKey, signature)) {
  fail("the signature does not verify with the public key in the app: the secret does not match the public key in the app. Nothing was written.");
}

const signatureFile = `${sumsFile}.sig`;
fs.writeFileSync(signatureFile, `${signature.toString("base64")}\n`);
console.log(`Signed ${path.basename(sumsFile)} (${bytes.length} bytes) -> ${signatureFile}; verified with the ${publicKeyFile === null ? "key built into the app" : "key from " + publicKeyFile}.`);
