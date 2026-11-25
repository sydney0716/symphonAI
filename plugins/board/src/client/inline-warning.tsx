export function InlineWarning({ message }: { message?: string }) {
  return message ? <> <span role="status" title={message} aria-label={message}>⚠</span></> : null
}
