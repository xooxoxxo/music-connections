/** SHA-256 of a string's UTF-8 bytes, as 64 lowercase hex digits. Uses Web Crypto (`crypto.subtle`). */
export const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};
