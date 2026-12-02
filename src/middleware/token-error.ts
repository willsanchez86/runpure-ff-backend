/** Tells a bad token (401) from a fault of ours (500) when Firebase refuses to verify (accounts spec §4.2). */
import { AuthErrorCode, FirebaseAuthError } from 'firebase-admin/auth';

/**
 * How firebase-admin 14.5.0 starts every message about the token itself: lib/auth/token-verifier.js,
 * safeDecode (decoding), verifyContent (custom token; "kid", "alg", "aud", "iss" and "sub" claims) and
 * mapJwtErrorToAuthError (signature, unknown key). The code can't tell them apart: the last line of
 * mapJwtErrorToAuthError gives a failed key download the same auth/argument-error, with the download's
 * own message. auth.test.ts fails if an upgrade changes these.
 */
const BAD_TOKEN_MESSAGES = ['Decoding Firebase ID token failed.', 'verifyIdToken() expects an ID token, but was given a ', 'Firebase ID token has '];

/** Reads one base64url JSON part of a token; undefined when it is not a JSON object. */
function readPart(part: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part ?? '', 'base64url').toString());
    if (typeof value !== 'object' || value === null) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * True when the token lacks what every Firebase ID token has: three parts, a header with a `kid` and a JSON
 * payload. firebase-admin throws a plain SyntaxError or TypeError for some of these (jws
 * lib/verify-stream.js, jwsDecode; token-verifier.js, verifyContent), as it does for a broken key file.
 */
function isMalformed(token: string): boolean {
  const [header, payload, signature] = token.split('.');
  if (signature === undefined || !readPart(payload)) return true;
  return typeof readPart(header)?.kid !== 'string';
}

/**
 * True only when the token is malformed, expired or not valid for this project. Everything else, including
 * any error not known here, is ours: answering 401 to it would sign every user out during an outage.
 */
export function isBadToken(error: unknown, token: string): boolean {
  if (isMalformed(token)) return true;
  if (!(error instanceof FirebaseAuthError)) return false;
  if (error.hasCode(AuthErrorCode.ID_TOKEN_EXPIRED)) return true;
  if (!error.hasCode(AuthErrorCode.INVALID_ARGUMENT)) return false;
  return BAD_TOKEN_MESSAGES.some((start) => error.message.startsWith(start));
}
