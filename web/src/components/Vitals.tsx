import { useCallback, useEffect, useRef, useState } from 'react'
import { uiConfirm } from './DialogHost'
import {
  vitalsApi,
  type VitalsCardData,
  type VitalsConfig,
  type VitalsSample,
} from '../api'
import { CardState } from './Card'
import Sparkline from './Sparkline'
import { Icon } from './icons/Icon'
import { useI18n } from '../i18n'

const MAX_HISTORY = 30

export default function Vitals() {
  const { t } = useI18n()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [hint, setHint] = useState('')
  const [sample, setSample] = useState<VitalsSample | null>(null)
  const [cards, setCards] = useState<Record<string, VitalsCardData>>({})
  const [config, setConfig] = useState<VitalsConfig | null>(null)
  const [draft, setDraft] = useState<VitalsConfig | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [saving, setSaving] = useState(false)
  const [portFilter, setPortFilter] = useState('')
  const [busyPid, setBusyPid] = useState<number | null>(null)
  const [note, setNote] = useState('')

  const cpuHist = useRef<number[]>([])
  const memHist = useRef<number[]>([])
  const rxHist = useRef<number[]>([])
  const txHist = useRef<number[]>([])
  const [, setTick] = useState(0)

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const res = await vitalsApi.snapshot()
      setError('')
      setHint('')
      setSample(res.sample)
      setCards(res.cards)
      setConfig(res.config)
      setDraft((prev) => prev ?? res.config)

      const push = (buf: number[], val: number | null | undefined) => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          buf.push(val)
          if (buf.length > MAX_HISTORY) buf.shift()
        }
      }
      push(cpuHist.current, res.sample.cpu?.percent)
      const memTotal = res.sample.mem?.total
      const memUsed = res.sample.mem?.used
      push(
        memHist.current,
        memTotal && memUsed !== undefined ? Math.round((memUsed / memTotal) * 100) : null,
      )
      push(rxHist.current, res.sample.net?.rx)
      push(txHist.current, res.sample.net?.tx)
      setTick((n) => n + 1)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      if (e && typeof e === 'object' && 'hint' in e) setHint(String((e as { hint: string }).hint))
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => {
    const sec = Math.max(1, config?.interval ?? 3)
    const id = window.setInterval(() => {
      void load(true)
    }, sec * 1000)
    return () => window.clearInterval(id)
  }, [config?.interval, load])

  const handleSaveConfig = async () => {
    if (!draft) return
    setSaving(true)
    setNote('')
    try {
      const res = await vitalsApi.saveConfig(draft)
      setConfig(res.config)
      setDraft(res.config)
      setShowSettings(false)
      await load(true)
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleKill = async (pid: number, name: string, force: boolean) => {
    const msg = force
      ? t('vitals.confirmForce', { name, pid })
      : t('vitals.confirmStop', { name, pid })
    if (!(await uiConfirm({ message: msg, danger: true }))) return
    setBusyPid(pid)
    setNote('')
    try {
      const res = await vitalsApi.killProcess(pid, force)
      setNote(t('vitals.killedNote', { pid: res.pid, signal: res.signal }))
      await load(true)
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      const h = e && typeof e === 'object' && 'hint' in e ? String((e as { hint: string }).hint) : ''
      setNote(h ? `${m} (${h})` : m)
    } finally {
      setBusyPid(null)
    }
  }

  if (loading && !sample) {
    return <CardState kind="loading">{t('vitals.loading')}</CardState>
  }

  if (error && !sample) {
    return (
      <CardState kind="error" hint={hint}>
        {error}
      </CardState>
    )
  }

  const query = portFilter.trim().toLowerCase()
  const ports = (sample?.ports ?? []).filter((p) => {
    if (!query) return true
    return (
      String(p.port).includes(query) ||
      p.process.toLowerCase().includes(query) ||
      String(p.pid).includes(query)
    )
  })

  const metricOrder = ['cpu', 'memory', 'disk', 'network', 'battery', 'system', 'docker']

  return (
    <div className="space-y-4 text-[var(--ink-text)]" data-testid="vitals-panel">
      {/* Header actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-[var(--ink-text-3)]">{t('vitals.refreshNote')}</div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="ui-btn ui-btn--sm inline-flex items-center gap-1.5"
            onClick={() => setShowSettings((v) => !v)}
          >
            <Icon name="settings" className="w-3.5 h-3.5" />
            {t('vitals.settings')}
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--sm inline-flex items-center gap-1.5"
            onClick={() => void load(true)}
          >
            <Icon name="refresh" className="w-3.5 h-3.5" />
            {t('vitals.refresh')}
          </button>
        </div>
      </div>

      {note && (
        <div className="rounded-[var(--radius)] border border-[var(--ink-line)] bg-[var(--ink-2)] px-3 py-2 text-xs text-[var(--ink-text)]">
          {note}
        </div>
      )}

      {/* Settings drawer */}
      {showSettings && draft && (
        <div id="vitals-settings" className="bento-card p-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="block text-[var(--ink-text-2)]">{t('vitals.intervalLabel')}</span>
              <input
                type="number"
                min={1}
                max={60}
                value={draft.interval}
                onChange={(e) => setDraft({ ...draft, interval: Number(e.target.value) || 3 })}
                className="ui-input w-full"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[var(--ink-text-2)]">{t('vitals.diskLabel')}</span>
              <input
                type="text"
                value={draft.disk_path}
                onChange={(e) => setDraft({ ...draft, disk_path: e.target.value })}
                className="ui-input w-full"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[var(--ink-text-2)]">{t('vitals.ifaceLabel')}</span>
              <input
                type="text"
                value={draft.iface}
                onChange={(e) => setDraft({ ...draft, iface: e.target.value })}
                className="ui-input w-full"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[var(--ink-text-2)]">{t('vitals.processesLabel')}</span>
              <input
                type="number"
                min={1}
                max={12}
                value={draft.processes}
                onChange={(e) => setDraft({ ...draft, processes: Number(e.target.value) || 5 })}
                className="ui-input w-full"
              />
            </label>
          </div>
          <div className="mt-3 flex items-center justify-between">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-text-2)]">
              <input
                type="checkbox"
                checked={draft.docker}
                onChange={(e) => setDraft({ ...draft, docker: e.target.checked })}
              />
              {t('vitals.dockerLabel')}
            </label>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveConfig()}
              className="ui-btn ui-btn--primary ui-btn--sm"
            >
              {saving ? t('vitals.saving') : t('vitals.save')}
            </button>
          </div>
        </div>
      )}

      {/* Metric cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {metricOrder.map((key) => {
          const card = cards[key]
          if (!card) return null
          const spark =
            key === 'cpu'
              ? cpuHist.current
              : key === 'memory'
                ? memHist.current
                : key === 'network'
                  ? rxHist.current
                  : null
          const domain = key === 'cpu' || key === 'memory' ? { min: 0, max: 100 } : undefined
          return (
            <div key={key} id={`vitals-card-${key}`} className="bento-card p-3.5 flex flex-col justify-between gap-2">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium tracking-wide text-[var(--ink-text-3)]">
                    {t(`vitals.metric.${key}`)}
                  </span>
                  <span className="text-xs font-medium text-[var(--ink-text)] truncate">
                    {card.summary}
                  </span>
                </div>
                {card.blocks.length > 0 && (
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {card.blocks.map((b, idx) => (
                      <div key={idx} className="rounded-[var(--radius-sm)] bg-[var(--ink-3)] px-2 py-1">
                        <div className="text-[10px] text-[var(--ink-text-3)] truncate">{b.label}</div>
                        <div className="text-xs font-semibold text-[var(--ink-text)] truncate">
                          {b.value}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {spark && spark.length >= 2 && (
                <div className="pt-1 text-[var(--ink-accent-text)]">
                  <Sparkline values={spark} domain={domain} height={24} />
                </div>
              )}
              {card.detail.length > 0 && (
                <div className="text-[11px] text-[var(--ink-text-3)] space-y-0.5">
                  {card.detail.map((d, idx) => (
                    <div key={idx} className="truncate">
                      {d.text}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* Listening TCP Ports (Control Plane) */}
      <div data-testid="vitals-ports">
        <div id="vitals-ports" className="bento-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-semibold text-[var(--ink-text)]">
            {t('vitals.portsTitle', { count: sample?.ports?.length ?? 0 })}
          </h3>
          <input
            type="text"
            value={portFilter}
            onChange={(e) => setPortFilter(e.target.value)}
            placeholder={t('vitals.portsFilter')}
            className="ui-input w-56"
          />
        </div>
        {ports.length === 0 ? (
          <div className="text-xs text-[var(--ink-text-3)] py-2">{t('vitals.portsEmpty')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--ink-line)] text-[var(--ink-text-3)]">
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colPort')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colProcess')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colPid')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colAddress')}</th>
                  <th className="py-1.5 text-right font-medium">{t('vitals.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {ports.map((row) => (
                  <tr
                    key={`${row.pid}-${row.port}-${row.address}`}
                    className="border-b border-[var(--ink-line)] last:border-none"
                  >
                    <td className="py-1.5 pr-3 font-mono font-semibold text-[var(--ink-text)]">
                      :{row.port}
                    </td>
                    <td className="py-1.5 pr-3 text-[var(--ink-text)]">{row.process}</td>
                    <td className="py-1.5 pr-3 font-mono text-[var(--ink-text-2)]">{row.pid}</td>
                    <td className="py-1.5 pr-3 font-mono text-[var(--ink-text-3)]">{row.address}</td>
                    <td className="py-1.5 text-right space-x-1.5">
                      {row.protected ? (
                        <span className="inline-block rounded-[var(--radius-sm)] bg-[var(--ink-3)] px-1.5 py-0.5 text-[10px] text-[var(--ink-text-3)]">
                          {t('vitals.protected')}
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busyPid === row.pid}
                            onClick={() => void handleKill(row.pid, row.process, false)}
                            className="ui-btn ui-btn--sm"
                          >
                            {t('vitals.stop')}
                          </button>
                          <button
                            type="button"
                            disabled={busyPid === row.pid}
                            onClick={() => void handleKill(row.pid, row.process, true)}
                            className="ui-btn ui-btn--sm text-[var(--ink-danger-text)]"
                          >
                            {t('vitals.forceKill')}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        </div>
      </div>

      {/* Top Processes */}
      {sample && sample.top.length > 0 && (
        <div id="vitals-processes" className="bento-card p-4">
          <h3 className="text-sm font-semibold text-[var(--ink-text)] mb-3">
            {t('vitals.topProcessesTitle')}
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--ink-line)] text-[var(--ink-text-3)]">
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colPid')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colProcess')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colCpu')}</th>
                  <th className="py-1.5 pr-3 font-medium">{t('vitals.colMem')}</th>
                  <th className="py-1.5 text-right font-medium">{t('vitals.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {sample.top.map((proc) => (
                  <tr
                    key={proc.pid}
                    className="border-b border-[var(--ink-line)] last:border-none"
                  >
                    <td className="py-1.5 pr-3 font-mono text-[var(--ink-text-2)]">{proc.pid}</td>
                    <td className="py-1.5 pr-3 text-[var(--ink-text)] truncate max-w-[240px]" title={proc.command}>
                      {proc.name}
                    </td>
                    <td className="py-1.5 pr-3 font-mono text-[var(--ink-text)]">{proc.cpu.toFixed(1)}%</td>
                    <td className="py-1.5 pr-3 font-mono text-[var(--ink-text-2)]">{proc.mem.toFixed(1)}%</td>
                    <td className="py-1.5 text-right space-x-1.5">
                      {proc.protected ? (
                        <span className="inline-block rounded-[var(--radius-sm)] bg-[var(--ink-3)] px-1.5 py-0.5 text-[10px] text-[var(--ink-text-3)]">
                          {t('vitals.protected')}
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busyPid === proc.pid}
                            onClick={() => void handleKill(proc.pid, proc.name, false)}
                            className="ui-btn ui-btn--sm"
                          >
                            {t('vitals.stop')}
                          </button>
                          <button
                            type="button"
                            disabled={busyPid === proc.pid}
                            onClick={() => void handleKill(proc.pid, proc.name, true)}
                            className="ui-btn ui-btn--sm text-[var(--ink-danger-text)]"
                          >
                            {t('vitals.forceKill')}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
