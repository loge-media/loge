// What Loge loads from the internet, said once where the setup begins. The whole list is docs/network.md: keep both in step.
import { desktop } from "../lib/edition.ts";

export function NetworkNote() {
  return (
    <details id="network-note" className="advanced">
      <summary>What Loge loads from the internet</summary>
      <ul>
        <li>
          <b>Posters, descriptions and lists of popular titles</b>, mostly from TMDB. A search word or a title goes out
          for that, never who is watching.
        </li>
        <li>
          {desktop ? (
            <>
              <b>Updates</b>: every few hours Loge asks GitHub whether there is a newer version.
            </>
          ) : (
            <>
              <b>Programs</b>: the services you pick here, and once a day the question whether there is a newer Loge.
            </>
          )}
        </li>
        <li>
          <b>What your own sources need</b>: the ones you add, and your debrid service if you have one.
        </li>
      </ul>
      <p className="muted">
        Loge collects no usage statistics.{" "}
        <a href="https://github.com/loge-media/loge/blob/master/docs/network.md" target="_blank" rel="noreferrer">
          The whole list
        </a>
      </p>
    </details>
  );
}
