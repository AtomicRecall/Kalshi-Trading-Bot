// Splits a pasted or uploaded key file into its two parts: the Key ID and the private key (PEM), in either order, separated by a space or a new line.
// The PEM may have lost its line breaks (spaces instead), so it is rebuilt: header, 64-character lines, footer.
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

export function splitKeyFile(text) {
  const t = String(text ?? "").replace(/\r/g, "\n").trim();
  const m = t.match(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/);
  if (!m) {
    const id = t.match(UUID);
    return { keyId: id ? id[0] : /^\S+$/.test(t) ? t : "", pem: "" };
  }
  const body = m[2].replace(/[^A-Za-z0-9+/=]/g, "");
  const pem = `-----BEGIN ${m[1]}-----\n${(body.match(/.{1,64}/g) || []).join("\n")}\n-----END ${m[1]}-----\n`;
  const rest = (t.slice(0, m.index) + " " + t.slice(m.index + m[0].length)).trim();
  const id = rest.match(UUID);
  return { keyId: id ? id[0] : rest.split(/\s+/)[0] || "", pem };
}
