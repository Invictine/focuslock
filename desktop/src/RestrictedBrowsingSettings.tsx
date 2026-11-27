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

  function applySettings(settings: Settings) {
    setSelected(settings.sites);
    setTopics(settings.topics.join("\n"));
    setModel(settings.model ?? "");
  }

  useEffect(() => {
    if (!native) return;
    let current = true;
    void invoke<Settings>("get_restricted_browsing").then(settings => {
      if (!current) return;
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
      setNotice({ text: settings.sites.length ? "Restricted browsing saved on this PC." : "Restricted browsing is off." });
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
      setNotice({ text: "Codex is signed in and yt-dlp is available." });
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
        <p>Open a video-only search from a site’s block screen. FocusLock checks titles and descriptions against your topics before showing each batch.</p>
        {native ? (
          <form onSubmit={save}>
            <fieldset disabled={!loaded || busy || locked}>
              <legend>Sites</legend>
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
                <small className="field-help">One specific topic per line, up to eight.</small>
              </label>
              <label className="settings-field">
                <span>Codex model (optional)</span>
                <input value={model} maxLength={80} onChange={event => setModel(event.target.value)} placeholder="Default Codex model" />
              </label>
            </fieldset>
            <p>Install yt-dlp and sign in with <code>codex login</code>. Your topics and public video metadata are sent through Codex. X accepts public video post links.</p>
            {locked && <p role="status">These settings are locked during Strict Mode.</p>}
            <div className="restricted-settings-actions">
              <button className="primary-button" disabled={!loaded || busy || locked} type="submit">Save restricted browsing</button>
              <button className="secondary-button" disabled={busy} type="button" onClick={() => void checkSetup()}>Check setup</button>
            </div>
          </form>
        ) : <p>Available in the Windows app with the updated FocusLock browser extension.</p>}
        {notice && <p className={notice.error ? "inline-error" : undefined} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      </div>
    </section>
  );
}
