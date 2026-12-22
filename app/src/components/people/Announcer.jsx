// Says `text` to a screen reader whenever `id` changes, also when the words are the same as before. It has to stay in
// the page while what it talks about changes.
export function Announcer({ id, text }) {
  return (
    <p role="status" aria-live="polite" className="sr-only">
      <span key={id}>{text}</span>
    </p>
  );
}
