import QRCode from 'qrcode'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Copy, Download, Eye, RefreshCw, ShieldAlert } from 'lucide-react'
import { Modal, StatusBadge } from '@dashboard-collections/framework/overlays'
import {
  api,
  ApiError,
  type DeliveryPayload,
  type OperationPlan,
  type OperationRecord,
} from '../api/client.ts'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

export interface PendingOperationRequest {
  alias: string
  action: string
  resourceId?: string
  ifRevision?: string
  ifDigest?: string
  payload?: Record<string, unknown>
  title: string
}

interface Props {
  request: PendingOperationRequest | null
  t: ConsoleMessages
  onClose: () => void
  onCommitted: (record: OperationRecord) => void
  onRefreshState?: () => void
}

export function OperationModal({ request, t, onClose, onCommitted, onRefreshState }: Props) {
  const [phase, setPhase] = useState<'planning' | 'preview' | 'committing' | 'done' | 'error'>('planning')
  const [plan, setPlan] = useState<OperationPlan | null>(null)
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [errorCode, setErrorCode] = useState('')
  const [errorText, setErrorText] = useState('')
  const [isConflict, setIsConflict] = useState(false)
  const [isOutcomeUnknown, setIsOutcomeUnknown] = useState(false)
  const [isNotSent, setIsNotSent] = useState(false)
  const [readingBack, setReadingBack] = useState(false)
  const [readBackNote, setReadBackNote] = useState('')
  const [operation, setOperation] = useState<OperationRecord | null>(null)
  const [delivery, setDelivery] = useState<DeliveryPayload | null>(null)
  const [deliveryLoading, setDeliveryLoading] = useState(false)
  const [qrDataUrl, setQrDataUrl] = useState<string>('')
  const [deliveryCleared, setDeliveryCleared] = useState(false)
  const [copiedField, setCopiedField] = useState('')
  const deliveryAbortRef = useRef<AbortController | null>(null)
  const deliveryGenRef = useRef(0)

  const abortAndClearDelivery = useCallback((markCleared = true) => {
    deliveryGenRef.current += 1
    if (deliveryAbortRef.current) {
      deliveryAbortRef.current.abort()
      deliveryAbortRef.current = null
    }
    setDeliveryLoading(false)
    setDelivery(null)
    setQrDataUrl('')
    if (markCleared) setDeliveryCleared(true)
  }, [])

  useEffect(() => {
    if (!request) return
    let cancelled = false
    setPhase('planning')
    setPlan(null)
    setConfirmed(false)
    setErrorCode('')
    setErrorText('')
    setIsConflict(false)
    setIsOutcomeUnknown(false)
    setIsNotSent(false)
    setReadingBack(false)
    setReadBackNote('')
    setOperation(null)
    abortAndClearDelivery(false)
    setDeliveryCleared(false)
    setCopiedField('')

    void api
      .planOperation(request.alias, {
        action: request.action,
        resource_id: request.resourceId,
        if_revision: request.ifRevision,
        if_digest: request.ifDigest,
        payload: request.payload ?? {},
      })
      .then(res => {
        if (cancelled) return
        setPlan(res.plan)
        setIdempotencyKey(res.idempotency_key)
        setPhase('preview')
      })
      .catch(err => {
        if (cancelled) return
        if (err instanceof ApiError) {
          setIsConflict(err.code === 'revision_conflict')
          setIsNotSent(err.notSent)
          setErrorCode(err.code)
          setErrorText(err.message)
        } else {
          setErrorText(String(err))
        }
        setPhase('error')
      })

    return () => {
      cancelled = true
    }
  }, [request])

  // Auto-clear AND abort pending one-time delivery reveal on window blur, visibilitychange, or 60s timer (P0-04 / R05).
  useEffect(() => {
    if (!delivery && !deliveryLoading) return
    const timer = delivery ? window.setTimeout(() => abortAndClearDelivery(true), 60_000) : undefined
    const onBlur = () => abortAndClearDelivery(true)
    const onVis = () => {
      if (document.visibilityState === 'hidden') abortAndClearDelivery(true)
    }
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [delivery, deliveryLoading, abortAndClearDelivery])

  useEffect(() => {
    return () => abortAndClearDelivery(false)
  }, [abortAndClearDelivery])

  if (!request) return null

  const handleClose = () => {
    abortAndClearDelivery(false)
    onClose()
  }

  const handleCommit = async () => {
    if (!plan || !confirmed || phase === 'committing') return
    setPhase('committing')
    setErrorCode('')
    setErrorText('')
    setIsConflict(false)
    setIsOutcomeUnknown(false)
    setIsNotSent(false)
    setReadBackNote('')
    try {
      const res = await api.commitOperation(request.alias, plan.plan_id, {
        idempotency_key: idempotencyKey,
        expected_revision: plan.expected_revision,
        expected_digest: plan.expected_digest,
        confirm: true,
      })
      setOperation(res.operation)
      setIsOutcomeUnknown(
        res.operation.state === 'outcome_unknown' || res.operation.state === 'running',
      )
      setPhase('done')
      onCommitted(res.operation)
    } catch (err) {
      if (err instanceof ApiError) {
        setIsConflict(err.code === 'revision_conflict' || err.code === 'plan_expired')
        setIsNotSent(err.notSent)
        setIsOutcomeUnknown(
          !err.notSent && (err.code === 'outcome_unknown' || err.code === 'timeout' || err.status === 504),
        )
        setErrorCode(err.code)
        setErrorText(err.message)
      } else {
        setIsOutcomeUnknown(true)
        setErrorText(String(err))
      }
      setPhase('error')
    }
  }

  const handleReadBack = async () => {
    if (!request || readingBack) return
    setReadingBack(true)
    setReadBackNote('')
    try {
      const audit = await api.getAudit(request.alias)
      const ops = audit.product_operations?.items ?? []
      const matched = ops.find(
        op =>
          (operation && op.operation_id === operation.operation_id) ||
          (plan && op.plan_id === plan.plan_id),
      )
      onRefreshState?.()
      if (matched) {
        setOperation(matched)
        setIsOutcomeUnknown(matched.state === 'outcome_unknown' || matched.state === 'running')
        setPhase('done')
        setReadBackNote(t.readBackFound)
        onCommitted(matched)
      } else {
        setReadBackNote(t.readBackNotFound)
      }
    } catch (err) {
      setReadBackNote(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setReadingBack(false)
    }
  }

  const handleRevealDelivery = async () => {
    if (!operation || deliveryLoading) return
    if (deliveryAbortRef.current) deliveryAbortRef.current.abort()
    const ctrl = new AbortController()
    deliveryAbortRef.current = ctrl
    const gen = ++deliveryGenRef.current
    setDeliveryLoading(true)
    try {
      const res = await api.consumeDelivery(request.alias, operation.operation_id, ctrl.signal)
      if (ctrl.signal.aborted || deliveryGenRef.current !== gen) return
      setDelivery(res.delivery)
      setDeliveryCleared(false)
      const qrSource =
        typeof res.delivery.content.url === 'string'
          ? res.delivery.content.url
          : typeof res.delivery.content.invitation === 'string'
            ? JSON.stringify({
                hub_id: res.delivery.content.hub_id,
                origin: res.delivery.content.origin,
                invitation: res.delivery.content.invitation,
              })
            : ''
      if (qrSource) {
        try {
          const dataUrl = await QRCode.toDataURL(qrSource, { width: 220, margin: 4 })
          if (!ctrl.signal.aborted && deliveryGenRef.current === gen) {
            setQrDataUrl(dataUrl)
          }
        } catch {
          if (!ctrl.signal.aborted && deliveryGenRef.current === gen) {
            setQrDataUrl('')
          }
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted || deliveryGenRef.current !== gen) return
      setErrorText(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      setPhase('error')
    } finally {
      if (deliveryAbortRef.current === ctrl) deliveryAbortRef.current = null
      if (deliveryGenRef.current === gen) setDeliveryLoading(false)
    }
  }

  const handleCopy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedField(label)
      window.setTimeout(() => setCopiedField(''), 1800)
    } catch {
      // Clipboard unavailable in some sandboxed contexts.
    }
  }

  const handleDownloadYaml = (yaml: string) => {
    const blob = new Blob([yaml], { type: 'application/yaml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `ftlnav-subscription-${operation?.operation_id ?? 'export'}.yaml`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <Modal
      open={Boolean(request)}
      title={request.title}
      subtitle={`${request.alias} · ${request.action}`}
      onClose={phase === 'committing' ? undefined : handleClose}
      closeOnEscape={phase !== 'committing'}
      closeOnBackdrop={phase !== 'committing'}
      closeLabel={t.close}
      size="md"
      footer={
        <>
          {phase === 'preview' && plan && (
            <>
              <button type="button" className="btn" onClick={handleClose}>
                {t.cancel}
              </button>
              <button
                type="button"
                className={`btn ${plan.high_risk ? 'danger' : 'primary'}`}
                disabled={!confirmed}
                onClick={() => void handleCommit()}
                data-testid="operation-commit-btn"
              >
                {t.confirm}
              </button>
            </>
          )}
          {(phase === 'error' || phase === 'done') && (
            <>
              {isOutcomeUnknown && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={readingBack}
                  onClick={() => void handleReadBack()}
                  data-testid="operation-readback-btn"
                >
                  <RefreshCw size={14} className={readingBack ? 'spin' : ''} /> {t.readBackBtn}
                </button>
              )}
              <button type="button" className="btn" onClick={handleClose} data-testid="operation-close-btn">
                {t.close}
              </button>
            </>
          )}
        </>
      }
    >
      <div className="operation-modal-body" data-testid="operation-modal">
        {phase === 'planning' && <p role="status">{t.planning}</p>}

        {phase === 'committing' && <p role="status">{t.committing}</p>}

        {phase === 'preview' && plan && (
          <div className="plan-preview">
            {plan.high_risk && (
              <div className="alert-box danger" role="alert">
                <ShieldAlert size={16} /> <strong>{t.highRiskLabel}</strong>
              </div>
            )}
            <dl className="kv-list">
              <div><dt>{t.impactSummary}</dt><dd>{plan.impact.summary}</dd></div>
              <div><dt>{t.affectedObjects}</dt><dd>{plan.impact.affected_objects.join(', ') || '—'}</dd></div>
              <div><dt>{t.affectsConnections}</dt><dd>{plan.impact.affects_connections ? t.yes : t.no}</dd></div>
              <div><dt>{t.requiresRestart}</dt><dd>{plan.impact.requires_restart ? t.yes : t.no}</dd></div>
              <div><dt>{t.revision}</dt><dd><code>{plan.expected_revision}</code></dd></div>
            </dl>
            {plan.impact.warnings.length > 0 && (
              <div className="alert-box warn">
                <AlertTriangle size={15} />
                <ul>
                  {plan.impact.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            )}
            <label className="confirm-checkbox">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={e => setConfirmed(e.target.checked)}
                data-testid="operation-confirm-checkbox"
              />
              <span>{t.confirmCheck}</span>
            </label>
          </div>
        )}

        {phase === 'error' && (
          <div className="operation-error" data-testid="operation-error">
            {isOutcomeUnknown ? (
              <div className="alert-box warn" role="alert" data-testid="outcome-unknown-banner">
                <AlertTriangle size={16} />
                <div>
                  <strong>{t.outcomeUnknownTitle}</strong>
                  <p>{t.outcomeUnknownBody}</p>
                </div>
              </div>
            ) : isNotSent ? (
              <div className="alert-box danger" role="alert" data-testid="commit-not-sent-banner">
                <ShieldAlert size={16} />
                <div>
                  <strong>{t.commitNotSentNotice}</strong>
                  <p>{errorText}</p>
                </div>
              </div>
            ) : (
              <div className="alert-box danger" role="alert">
                <p>{isConflict ? t.conflictRetry : errorText}</p>
              </div>
            )}
            {errorCode && (
              <details className="dc-raw-disclosure">
                <summary>{t.rawDiagnosticsLabel}</summary>
                <code>{errorCode}: {errorText}</code>
              </details>
            )}
            {readBackNote && <p className="muted-text" data-testid="readback-note">{readBackNote}</p>}
          </div>
        )}

        {phase === 'done' && operation && (
          <div className="operation-done" data-testid="operation-done">
            <div className="inline-actions">
              <CheckCircle2 size={18} />
              <StatusBadge
                status={
                  operation.state === 'succeeded'
                    ? 'healthy'
                    : operation.state === 'outcome_unknown'
                      ? 'warning'
                      : 'critical'
                }
                label={translateStatus(operation.state, t)}
              />
              <code>{operation.operation_id}</code>
            </div>
            {readBackNote && <p className="muted-text" data-testid="readback-note">{readBackNote}</p>}
            {operation.has_delivery && !delivery && !deliveryCleared && (
              <div className="delivery-cta">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void handleRevealDelivery()}
                  data-testid="reveal-delivery-btn"
                >
                  <Eye size={14} /> {t.revealDelivery}
                </button>
              </div>
            )}
            {deliveryCleared && <p className="muted-text">{t.deliveryCleared}</p>}
            {delivery && (
              <div className="delivery-secret-box" data-testid="delivery-secret-box">
                <h3>{t.deliveryTitle}</h3>
                <p className="muted-text">{delivery.notice}</p>
                {typeof delivery.content.url === 'string' && (
                  <div className="secret-row">
                    <code>{delivery.content.url}</code>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => void handleCopy('url', String(delivery.content.url))}
                    >
                      <Copy size={13} /> {copiedField === 'url' ? t.copied : t.copy}
                    </button>
                  </div>
                )}
                {typeof delivery.content.invitation === 'string' && (
                  <div className="secret-row">
                    <code>{delivery.content.invitation}</code>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => void handleCopy('invitation', String(delivery.content.invitation))}
                    >
                      <Copy size={13} /> {copiedField === 'invitation' ? t.copied : t.copy}
                    </button>
                  </div>
                )}
                {typeof delivery.content.yaml === 'string' && (
                  <div className="inline-actions">
                    <button
                      type="button"
                      className="btn small primary"
                      onClick={() => handleDownloadYaml(String(delivery.content.yaml))}
                    >
                      <Download size={13} /> {t.downloadYaml}
                    </button>
                    <p className="muted-text">{t.deliveryYamlNotice}</p>
                  </div>
                )}
                {qrDataUrl && (
                  <div className="qr-box">
                    <img src={qrDataUrl} alt="Subscription QR" width={180} height={180} />
                    <p className="muted-text">{t.deliveryQrNotice}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
