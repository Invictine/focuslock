import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

const sites = [
  { id: "youtube", name: "YouTube" },
  { id: "x", name: "X" },
] as const;

type Site = (typeof sites)[number]["id"];
type Settings = { sites: Site[]; topics: string[]; model: string | null };

export default function RestrictedBrowsingSettings({ locked, native }: {
  locked: boolean;
  native: boolean;
}) {
  const [selected, setSelected] = useState<Site[]>([]);
  const [topics, setTopics] = useState("");
  const [model, setModel] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  function applySettings(settings: Settings | null | undefined) {
    setSelected(Array.isArray(settings?.sites) ? settings.sites : []);
    setTopics(Array.isArray(settings?.topics) ? settings.topics.join("\n") : "");
    setModel(typeof settings?.model === "string" ? settings.model : "");
  }

  useEffect(() => {
    if (!native) return;
    let current = true;
    void invoke<Settings>("get_restricted_browsing").then(settings => {
      if (!current) return;
      if (!settings || !Array.isArray(settings.sites)) {
        setNotice({ text: "Could not read restricted browsing settings on this PC.", error: true });
        return;
      }
      applySettings(settings);
      setLoaded(true);
    }).catch(error => {
      if (current) setNotice({ text: String(error), error: true });
    });
    return () => { current = false; };
  }, [native]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const settings = await invoke<Settings>("set_restricted_browsing", {
        settings: { sites: selected, topics: topics.split("\n").map(line => line.trim()).filter(Boolean), model: model.trim() || null },
      });
      applySettings(settings);
      setNotice({ text: settings.sites.length ? "AI topic tracking saved on this PC." : "AI topic tracking is off. Search-and-video-only mode stays active by default when blocked." });
    } catch (error) {
      setNotice({ text: String(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function checkSetup() {
    setBusy(true);
    setNotice(null);
    try {
      await invoke("check_restricted_browsing");
      setNotice({ text: "Codex is signed in and ready for AI topic tracking." });
    } catch (error) {
      setNotice({ text: String(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-group">
      <h2>Restricted browsing</h2>
      <div className="restricted-browsing-settings">
        <p>When YouTube or X is blocked by FocusLock, homepages, feeds, comments, and recommendations stay disabled by default so only search and video playback load. Enable AI topic tracking below to filter results and videos by topic on top of that.</p>
        {native ? (
          <form onSubmit={save}>
            <fieldset disabled={!loaded || busy || locked}>
              <legend>AI topic tracking (optional)</legend>
              <div className="restricted-site-options">
                {sites.map(site => (
                  <label key={site.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(site.id)}
                      onChange={event => setSelected(event.target.checked
                        ? [...selected, site.id]
                        : selected.filter(id => id !== site.id))}
                    />
                    {site.name}
                  </label>
                ))}
              </div>
              <label className="settings-field">
                <span>Allowed topics</span>
                <textarea
                  value={topics}
                  onChange={event => setTopics(event.target.value)}
                  required={selected.length > 0}
                  rows={3}
                  maxLength={968}
                  placeholder="CBSE Class 12 calculus"
                />
                <small className="field-help">One specific topic per line, up to eight. Required when AI topic tracking is enabled for a site.</small>
              </label>
              <label className="settings-field">
                <span>Codex model (optional)</span>
                <input value={model} maxLength={80} onChange={event => setModel(event.target.value)} placeholder="Default Codex model" />
              </label>
            </fieldset>
            <p>AI topic tracking uses your local <code>codex login</code> session to check visible video titles and descriptions before showing search results or starting playback. Leave both sites unchecked for search-and-video-only mode without AI.</p>
            {locked && <p role="status">These settings are locked during Strict Mode.</p>}
            <div className="restricted-settings-actions">
              <button className="primary-button" disabled={!loaded || busy || locked} type="submit">Save AI topic tracking</button>
              <button className="secondary-button" disabled={busy} type="button" onClick={() => void checkSetup()}>Check Codex setup</button>
            </div>
          </form>
        ) : <p>Available in the Windows app with the updated FocusLock browser extension.</p>}
        {notice && <p className={notice.error ? "inline-error" : undefined} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      </div>
    </section>
  );
}
