export function isLoopbackAuthority(authority: string | undefined): authority is string {
  if (authority === undefined) return false;
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/i.exec(authority);
  return match !== null && match[0] === authority && (match[1] === undefined || Number(match[1]) <= 65535);
}
