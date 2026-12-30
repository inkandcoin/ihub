import { useCallback, useEffect, useState } from 'react'
import { api, type CardEntry, type CardGroup } from '../api'
import Card, { CardState } from './Card'
import { Icon } from './icons/Icon'
import { useI18n } from '../i18n'
import { uiConfirm } from './DialogHost'

/**
 * Panel for the two user-declared card plugins: `services` (checked things) and `links` (bookmarks).
 *
 * One entry = one wall cell (`svc.<id>` / `link.<id>`). The panel is a **view over the YAML file**:
 * adding, editing and deleting here writes `~/.ihub/services.yaml` / `links.yaml` through
 * `POST /api/services` — the same file the CLI and a hand edit touch, so the three are equivalent.
 *
 * What it deliberately does not do: it does not own the widget catalogue (the backend decides which
 * `type`s exist) and it does not guess credentials — a value written as `${NAME}` is resolved by the
 * backend at request time, and this panel never sees the secret.
 */

type Kind = 'services' | 'links'

export default function CardsPanel({ kind }: { kind: Kind }) {
  const { t } = useI18n()
  const isServices = kind === 'services'
  const [groups, setGroups] = useState<CardGroup[]>([])
  const [configPath, setConfigPath] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')
  /** Result of the last "test" click, per entry id */
  const [probes, setProbes] = useState<Record<string, string>>({})
  /** The entry being edited (`null` id = a new one) */
  const [draft, setDraft] = useState<(Partial<CardEntry> & { group: string }) | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    setHint('')
    try {
      const out = isServices ? await api.servicesList() : await api.linksList()
      setGroups(out.groups)
      setWarnings(out.warnings)
      setConfigPath(out.config_path)
    } catch (e) {
      setGroups([])
      setError(e instanceof Error ? e.message : String(e))
      if (e && typeof e === 'object' && 'hint' in e) setHint(String((e as { hint: string }).hint))
    } finally {
      setLoading(false)
    }
  }, [isServices])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * The wire shape for one entry. `enabled` is **not** a form field any more: whether a card is drawn
   * is the wall's own business now (edit mode's ✕ hides it, the component library brings it back), and
   * the file's `enabled: false` is only honored so an imported homepage YAML keeps behaving. Keeping
   * the flag on save means editing a hand-disabled entry does not silently switch it back on.
   */
  const payloadOf = (draft: Partial<CardEntry> & { group: string }, enabled: boolean) => {
    // The widget block is edited as "type + url + field mappings"; the backend validates it and
    // reports an unknown type as a warning on the wall instead of rejecting the whole entry.
    const widget = isServices && draft.widgets?.[0]?.type
      ? {
          ...draft.widgets[0],
          type: draft.widgets[0].type,
          url: draft.widgets[0].url ?? '',
          mappings: (draft.widgets[0].mappings ?? []).filter((m) => m.field && m.label),
        }
      : undefined
    const payload: Record<string, unknown> = {
      id: draft.id ?? '',
      title: (draft.title ?? '').trim(),
      group: draft.group ?? '',
      href: draft.href ?? '',
      description: draft.description ?? '',
      icon: draft.icon ?? '',
      abbr: draft.abbr ?? '',
      ping: draft.ping ?? '',
      siteMonitor: draft.monitor ?? '',
      enabled,
    }
    if (!isServices) {
      payload.href_lan = draft.href_lan ?? ''
      payload.href_wan = draft.href_wan ?? ''
    }
    if (widget) payload.widget = widget
    return payload
  }

  const save = async () => {
    if (!draft) return
    if (!(draft.title ?? '').trim()) {
      setNote(t('cards.panel.titleRequired'))
      return
    }
    setBusy('save')
    setNote('')
    try {
      const payload = payloadOf(draft, draft.enabled ?? true)
      const out = isServices ? await api.servicesSave(payload) : await api.linksSave(payload)
      setNote(t('cards.panel.saved', { id: out.id, path: out.path }))
      setDraft(null)
      await load()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  /** Turn a hand-disabled entry back on (the old form checkbox is gone; its badge is the entry point) */
  const enable = async (entry: CardEntry) => {
    setBusy(`enable:${entry.id}`)
    try {
      const payload = payloadOf(entry, true)
      if (isServices) await api.servicesSave(payload)
      else await api.linksSave(payload)
      await load()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const remove = async (id: string) => {
    if (
      !(await uiConfirm({
        message: t('cards.panel.deleteAsk', { id }),
        confirmLabel: t('common.delete'),
        danger: true,
      }))
    ) {
      return
    }
    setBusy(`del:${id}`)
    try {
      if (isServices) await api.servicesRemove(id)
      else await api.linksRemove(id)
      await load()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const probe = async (id: string) => {
    setBusy(`probe:${id}`)
    try {
      const out = await api.servicesProbe(id)
      const detail = (out.result.detail ?? []).map((d) => d.text).join(' · ')
      setProbes((p) => ({
        ...p,
        [id]: [out.result.status ?? '?', out.result.summary, detail].filter(Boolean).join(' — '),
      }))
    } catch (e) {
      setProbes((p) => ({ ...p, [id]: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy('')
    }
  }

  const all = groups.flatMap((g) => g.entries)

  return (
    <Card
      id={`${kind}-panel`}
      title={t(isServices ? 'cards.services.title' : 'cards.links.title')}
      subtitle={t('cards.panel.subtitle', { count: all.length, path: configPath || '…' })}
      icon={<Icon name={isServices ? 'server' : 'bookmark'} />}
      actions={
        <button
          className="ui-btn ui-btn--sm"
          onClick={() =>
            setDraft({ title: '', id: '', group: groups[0]?.name ?? '', enabled: true })
          }
        >
          <Icon name="plus" size={12} />
          {t('cards.panel.add')}
        </button>
      }
    >
      {warnings.length > 0 && (
        <ul className="mb-2 space-y-0.5">
          {warnings.map((w) => (
            <li key={w} className="text-[11px] text-[var(--ink-warn-text)]">
              {w}
            </li>
          ))}
        </ul>
      )}
      {note && <div className="mb-2 text-[11px] text-[var(--ink-text-2)]">{note}</div>}

      {draft && (
        <div className="mb-3 rounded-[var(--radius)] border border-[var(--ink-line)] p-3 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Field label={t('cards.panel.name')}>
              <input
                className="ui-input"
                value={draft.title ?? ''}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                placeholder={t('cards.panel.namePlaceholder')}
                autoFocus
              />
            </Field>
            <Field label={t('cards.panel.id')} hint={t('cards.panel.idHint')}>
              <input
                className="ui-input"
                value={draft.id ?? ''}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                placeholder={t('cards.panel.idPlaceholder')}
              />
            </Field>
            <Field label={t('cards.panel.group')}>
              <input
                className="ui-input"
                value={draft.group ?? ''}
                onChange={(e) => setDraft({ ...draft, group: e.target.value })}
                placeholder={t('cards.panel.groupPlaceholder')}
                list={`${kind}-groups`}
              />
              <datalist id={`${kind}-groups`}>
                {groups.map((g) => (
                  <option key={g.name} value={g.name} />
                ))}
              </datalist>
            </Field>
            <Field label={t('cards.panel.href')}>
              <input
                className="ui-input"
                value={draft.href ?? ''}
                onChange={(e) => setDraft({ ...draft, href: e.target.value })}
                placeholder="https://"
              />
            </Field>
            <Field label={t('cards.panel.description')}>
              <input
                className="ui-input"
                value={draft.description ?? ''}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </Field>
            <Field label={t('cards.panel.icon')} hint={t('cards.panel.iconHint')}>
              <input
                className="ui-input"
                value={draft.icon ?? ''}
                onChange={(e) => setDraft({ ...draft, icon: e.target.value })}
                placeholder={t('cards.panel.iconPlaceholder')}
              />
            </Field>
            {isServices ? (
              <>
                <Field label={t('cards.panel.ping')} hint={t('cards.panel.pingHint')}>
                  <input
                    className="ui-input"
                    value={draft.ping ?? ''}
                    onChange={(e) => setDraft({ ...draft, ping: e.target.value })}
                    placeholder={t('cards.panel.pingPlaceholder')}
                  />
                </Field>
                <Field label={t('cards.panel.monitor')} hint={t('cards.panel.monitorHint')}>
                  <input
                    className="ui-input"
                    value={draft.monitor ?? ''}
                    onChange={(e) => setDraft({ ...draft, monitor: e.target.value })}
                    placeholder="https://"
                  />
                </Field>
                <Field label={t('cards.panel.widgetType')} hint={t('cards.panel.widgetTypeHint')}>
                  <input
                    className="ui-input"
                    value={draft.widgets?.[0]?.type ?? ''}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        widgets: [{ ...(draft.widgets?.[0] ?? { url: '', mappings: [] }), type: e.target.value }],
                      })
                    }
                    placeholder="proxmox / traefik / adguard / http"
                    list={`${kind}-types`}
                  />
                  <datalist id={`${kind}-types`}>
                    {['proxmox', 'traefik', 'adguard', 'http', 'customapi'].map(
                      (type) => (
                        <option key={type} value={type} />
                      ),
                    )}
                  </datalist>
                </Field>
                <Field label={t('cards.panel.widgetUrl')}>
                  <input
                    className="ui-input"
                    value={draft.widgets?.[0]?.url ?? ''}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        widgets: [{ ...(draft.widgets?.[0] ?? { type: 'http', mappings: [] }), url: e.target.value }],
                      })
                    }
                    placeholder="http://192.168.1.10:9000"
                  />
                </Field>
              </>
            ) : (
              <>
                <Field label={t('cards.panel.hrefLan')} hint={t('cards.panel.hrefLanHint')}>
                  <input
                    className="ui-input"
                    value={draft.href_lan ?? ''}
                    onChange={(e) => setDraft({ ...draft, href_lan: e.target.value })}
                    placeholder="http://192.168.1.10"
                  />
                </Field>
                <Field label={t('cards.panel.hrefWan')} hint={t('cards.panel.hrefWanHint')}>
                  <input
                    className="ui-input"
                    value={draft.href_wan ?? ''}
                    onChange={(e) => setDraft({ ...draft, href_wan: e.target.value })}
                    placeholder="https://example.com"
                  />
                </Field>
                <Field label={t('cards.panel.abbr')} hint={t('cards.panel.abbrHint')}>
                  <input
                    className="ui-input"
                    value={draft.abbr ?? ''}
                    maxLength={4}
                    onChange={(e) => setDraft({ ...draft, abbr: e.target.value })}
                    placeholder="GH"
                  />
                </Field>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 pt-1">
            <button className="ui-btn ui-btn--sm" disabled={busy === 'save'} onClick={() => void save()}>
              {t('common.save')}
            </button>
            <button className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setDraft(null)}>
              {t('common.cancel')}
            </button>
            <span className="ui-meta">{t('cards.panel.idHint')}</span>
          </div>
        </div>
      )}

      {loading && <CardState kind="loading">{t('common.loading')}</CardState>}
      {!loading && error && (
        <CardState kind="error" hint={hint}>
          {error}
        </CardState>
      )}
      {!loading && !error && all.length === 0 && (
        <CardState kind="empty">{t('cards.panel.empty')}</CardState>
      )}

      {groups.map((group) => (
        <section key={group.name} className="mt-3">
          <h3 className="mb-1 text-[11px] uppercase tracking-wide text-[var(--ink-text-3)]">
            {group.name || t('cards.panel.noGroup')}
          </h3>
          <ul className="divide-y divide-[var(--ink-line)]">
            {group.entries.map((entry) => (
              <li key={entry.id} className="flex items-start gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium">{entry.title}</span>
                    <code className="text-[10px] text-[var(--ink-text-3)]">{entry.id}</code>
                    {entry.ping && <Badge>{t('cards.panel.badgePing')}</Badge>}
                    {entry.monitor && <Badge>{t('cards.panel.badgeMonitor')}</Badge>}
                    {entry.widgets?.map((w) => (
                      <Badge key={w.type}>{w.type}</Badge>
                    ))}
                    {!entry.enabled && (
                      // 手改成 `enabled: false` 的条目（多半是从 homepage 抄过来的）：留一条**回得来**的路。
                      // 表单里不再有这个开关，所以这里就是唯一入口。
                      <button
                        type="button"
                        data-card-enable
                        disabled={busy === `enable:${entry.id}`}
                        onClick={() => void enable(entry)}
                        title={t('cards.panel.badgeOffEnable')}
                        className="rounded bg-[var(--ink-4)] px-1.5 py-0.5 text-[10px] text-[var(--ink-accent-text)] hover:bg-[var(--ink-3)]"
                      >
                        {t('cards.panel.badgeOff')}
                      </button>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-[var(--ink-text-3)]">
                    {entry.description || entry.href || '—'}
                  </div>
                  {probes[entry.id] && (
                    <div className="mt-0.5 text-[11px] text-[var(--ink-text-2)]">{probes[entry.id]}</div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {isServices && (
                    <button
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      disabled={busy === `probe:${entry.id}`}
                      onClick={() => void probe(entry.id)}
                    >
                      {t('cards.panel.test')}
                    </button>
                  )}
                  <button className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setDraft({ ...entry })}>
                    {t('cards.panel.edit')}
                  </button>
                  <button
                    className="ui-btn ui-btn--sm ui-btn--ghost"
                    disabled={busy === `del:${entry.id}`}
                    onClick={() => void remove(entry.id)}
                    title={t('cards.panel.delete')}
                    aria-label={t('cards.panel.delete')}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Card>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-0.5 block text-[11px] text-[var(--ink-text-3)]">{label}</span>
      {children}
      {hint && <span className="mt-0.5 block text-[10px] text-[var(--ink-text-3)]">{hint}</span>}
    </label>
  )
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded bg-[var(--ink-4)] px-1.5 py-0.5 text-[10px] text-[var(--ink-text-2)]">
      {children}
    </span>
  )
}
