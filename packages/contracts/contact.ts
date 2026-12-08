// This public address is displayed by both the website and the app. A missing
// or malformed deployment value must never become a clickable mail link.
export function welfareContact(input = process.env.GH_WELFARE_EMAIL ?? "") {
  const address = input.trim();
  const enabled =
    address.length <= 254 &&
    /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(
      address,
    ) &&
    !/\.(?:example|test|invalid|localhost)$/i.test(address);
  return {
    address: enabled ? address : "welfare@growinghome.example",
    enabled,
  };
}
