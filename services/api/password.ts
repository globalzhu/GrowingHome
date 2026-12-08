import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
const memory = 65536,
  passes = 3,
  parallelism = 1;
function derive(message: string, nonce: Buffer) {
  return new Promise<Buffer>((resolve, reject) =>
    argon2(
      "argon2id",
      { message, nonce, memory, passes, parallelism, tagLength: 32 },
      (e, b) => (e ? reject(e) : resolve(b)),
    ),
  );
}
export async function hash(password: string) {
  const salt = randomBytes(16);
  return [
    "$argon2id",
    "v=19",
    "m=65536,t=3,p=1",
    salt.toString("base64"),
    (await derive(password, salt)).toString("base64"),
  ].join("$");
}
export async function verify(encoded: string, password: string) {
  const [, type, version, settings, salt, tag] = encoded.split("$");
  if (
    type !== "argon2id" ||
    version !== "v=19" ||
    settings !== "m=65536,t=3,p=1"
  )
    return false;
  const expected = Buffer.from(tag, "base64");
  return (
    expected.length === 32 &&
    timingSafeEqual(
      expected,
      await derive(password, Buffer.from(salt, "base64")),
    )
  );
}
