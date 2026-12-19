import QRCode from 'qrcode'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Copy, Download, Eye, RefreshCw, ShieldAlert, X } from 'lucide-react'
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
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [phase, setPhase] = useState<'planning' | 'preview' | 'committing' | 'done' | 'error'>('planning')
  const [plan, setPlan] = useState<OperationPlan | null>(null)
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [errorText, setErrorText] = useState('')
  const [isConflict, setIsConflict] = useState(false)
  const [isOutcomeUnknown, setIsOutcomeUnknown] = useState(false)
  const [readingBack, setReadingBack] = useState(false)
  const [readBackNote, setReadBackNote] = useState('')
  const [operation, setOperation] = useState<OperationRecord | null>(null)
  const [delivery, setDelivery] = useState<DeliveryPayload | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string>('')
  const [deliveryCleared, setDeliveryCleared] = useState(false)
  const [copiedField, setCopiedField] = useState('')

  useEffect(() => {
    const dialog = dialogRef.current
    if (!request || !dialog) return
    if (!dialog.open) dialog.showModal()
    let cancelled = false
    setPhase('planning')
    setPlan(null)
    setConfirmed(false)
    setErrorText('')
    setIsConflict(false)
    setIsOutcomeUnknown(false)
    setReadingBack(false)
    setReadBackNote('')
    setOperation(null)
    setDelivery(null)
    setQrDataUrl('')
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
          setErrorText(`${err.code}: ${err.message}`)
        } else {
          setErrorText(String(err))
        }
        setPhase('error')
      })

    return () => {
      cancelled = true
    }
  }, [request])

  // Auto-clear one-time delivery secret view on window blur or 60-second timer.
  useEffect(() => {
    if (!delivery) return
    const clearSecret = () => {
      setDelivery(null)
      setQrDataUrl('')
      setDeliveryCleared(true)
    }
    const timer = window.setTimeout(clearSecret, 60_000)
    const onBlur = () => clearSecret()
    window.addEventListener('blur', onBlur)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', onBlur)
    }
  }, [delivery])

  if (!request) return null

  const handleClose = () => {
    setDelivery(null)
    setQrDataUrl('')
    dialogRef.current?.close()
    onClose()
  }

  const handleCommit = async () => {
    if (!plan || !confirmed || phase === 'committing') return
    setPhase('committing')
    setErrorText('')
    setIsConflict(false)
    setIsOutcomeUnknown(false)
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
        setIsOutcomeUnknown(
          err.code === 'outcome_unknown' || err.code === 'timeout' || err.status === 504,
        )
        setErrorText(`${err.code}: ${err.message}`)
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
    if (!operation) return
    try {
      const res = await api.consumeDelivery(request.alias, operation.operation_id)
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
        const dataUrl = await QRCode.toDataURL(qrSource, {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 220,
        })
        setQrDataUrl(dataUrl)
      }
    } catch (err) {
      setErrorText(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      setDeliveryCleared(true)
    }
  }

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedField(label)
      window.setTimeout(() => setCopiedField(''), 2000)
    } catch {
      // Clipboard may require focus; value remains selectable in readonly field.
    }
  }

  const downloadYaml = (yaml: string, subId: string) => {
    const blob = new Blob([yaml], { type: 'application/yaml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `ftlnav-subscription-${subId.slice(0, 8)}.yaml`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <dialog
      ref={dialogRef}
      className="console-dialog"
      aria-labelledby="op-dialog-title"
      onCancel={event => {
        event.preventDefault()
        handleClose()
      }}
    >
      <div className="dialog-frame">
        <header className="dialog-header">
          <h2 id="op-dialog-title">{request.title}</h2>
          <button type="button" className="icon-btn" aria-label={t.close} onClick={handleClose}>
            <X size={16} />
          </button>
        </header>

        <div className="dialog-body">
          {phase === 'planning' && <p role="status">{t.planning}</p>}

          {phase === 'error' && (
            <div
              className={`alert-box ${isOutcomeUnknown ? 'warn' : 'danger'}`}
              role="alert"
              data-testid={isOutcomeUnknown ? 'outcome-unknown-alert' : 'operation-error-alert'}
            >
              {isOutcomeUnknown ? <AlertTriangle size={18} /> : <ShieldAlert size={18} />}
              <div>
                <strong>{errorText}</strong>
                {isConflict && <p>{t.conflictRetry}</p>}
                {isOutcomeUnknown && <p>{t.outcomeUnknownBanner}</p>}
                {readBackNote && <p className="muted-text">{readBackNote}</p>}
                {isOutcomeUnknown && (
                  <div className="inline-actions">
                    <button
                      type="button"
                      className="btn small"
                      data-testid="readback-state-btn"
                      disabled={readingBack}
                      onClick={() => void handleReadBack()}
                    >
                      <RefreshCw size={13} className={readingBack ? 'spin' : ''} />{' '}
                      {readingBack ? t.readingBackState : t.readBackState}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {plan && (phase === 'preview' || phase === 'committing') && (
            <div className="plan-preview">
              <div className="kv-grid">
                <div>
                  <span>{t.impactSummary}</span>
                  <strong>{plan.impact.summary}</strong>
                </div>
                <div>
                  <span>{t.affectedObjects}</span>
                  <code>{plan.impact.affected_objects.join(', ') || '—'}</code>
                </div>
                <div>
                  <span>{t.affectsConnections}</span>
                  <strong>{plan.impact.affects_connections ? t.yes : t.no}</strong>
                </div>
                <div>
                  <span>{t.requiresRestart}</span>
                  <strong>{plan.impact.requires_restart ? t.yes : t.no}</strong>
                </div>
                <div>
                  <span>{t.revision}</span>
                  <code>{plan.expected_revision}</code>
                </div>
              </div>

              {plan.impact.warnings.length > 0 && (
                <div className="alert-box warn" role="note">
                  <AlertTriangle size={18} />
                  <ul>
                    {plan.impact.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              <pre className="code-block">{JSON.stringify(plan.impact.diff, null, 2)}</pre>

              <label className="confirm-check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={phase === 'committing'}
                  onChange={e => setConfirmed(e.target.checked)}
                />
                <span>{t.confirmCheck}</span>
              </label>
            </div>
          )}

          {phase === 'done' && operation && (
            <div className="operation-result">
              <div
                className={`alert-box ${
                  operation.state === 'succeeded'
                    ? 'good'
                    : operation.state === 'outcome_unknown' || operation.state === 'running'
                      ? 'warn'
                      : 'danger'
                }`}
                role="status"
                data-testid={
                  operation.state === 'outcome_unknown' ? 'outcome-unknown-result' : 'operation-done-result'
                }
              >
                {operation.state === 'succeeded' ? (
                  <CheckCircle2 size={18} />
                ) : operation.state === 'outcome_unknown' || operation.state === 'running' ? (
                  <AlertTriangle size={18} />
                ) : (
                  <ShieldAlert size={18} />
                )}
                <div>
                  <strong>
                    {operation.action} · {translateStatus(operation.state, t)}
                  </strong>
                  <p>
                    {t.operationIdLabel}: <code>{operation.operation_id}</code>
                  </p>
                  {(operation.state === 'outcome_unknown' || operation.state === 'running') && (
                    <p>{t.outcomeUnknownBanner}</p>
                  )}
                  {operation.error && (
                    <p>
                      {operation.error.code}: {operation.error.message}
                    </p>
                  )}
                  {readBackNote && <p className="muted-text">{readBackNote}</p>}
                  {(operation.state === 'outcome_unknown' || operation.state === 'running') && (
                    <div className="inline-actions">
                      <button
                        type="button"
                        className="btn small"
                        data-testid="readback-state-btn"
                        disabled={readingBack}
                        onClick={() => void handleReadBack()}
                      >
                        <RefreshCw size={13} className={readingBack ? 'spin' : ''} />{' '}
                        {readingBack ? t.readingBackState : t.readBackState}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {operation.summary && (
                <pre className="code-block">{JSON.stringify(operation.summary, null, 2)}</pre>
              )}

              {operation.has_delivery && !delivery && !deliveryCleared && (
                <div className="delivery-cta">
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="reveal-delivery-btn"
                    onClick={() => void handleRevealDelivery()}
                  >
                    <Eye size={15} /> {t.revealDelivery}
                  </button>
                </div>
              )}

              {deliveryCleared && (
                <div className="alert-box warn" role="status">
                  <AlertTriangle size={16} />
                  <p>{t.deliveryCleared}</p>
                </div>
              )}

              {delivery && (
                <section className="delivery-box" aria-label={t.deliveryTitle}>
                  <h3>{t.deliveryTitle}</h3>
                  <p className="muted-text">{delivery.notice}</p>

                  {typeof delivery.content.url === 'string' && (
                    <div className="secret-row">
                      <label>
                        <span>{t.deliverySubUrlLabel}</span>
                        <input
                          type="text"
                          readOnly
                          value={delivery.content.url}
                          data-testid="delivery-url-input"
                        />
                      </label>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void copyText('url', String(delivery.content.url))}
                      >
                        <Copy size={14} /> {copiedField === 'url' ? t.copied : t.copy}
                      </button>
                    </div>
                  )}

                  {typeof delivery.content.invitation === 'string' && (
                    <div className="secret-row">
                      <label>
                        <span>{t.inviteToken}</span>
                        <input
                          type="text"
                          readOnly
                          value={delivery.content.invitation}
                          data-testid="delivery-invite-input"
                        />
                      </label>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void copyText('invite', String(delivery.content.invitation))}
                      >
                        <Copy size={14} /> {copiedField === 'invite' ? t.copied : t.copy}
                      </button>
                    </div>
                  )}

                  {typeof delivery.content.yaml === 'string' && (
                    <div className="yaml-delivery">
                      <p className="muted-text">{t.deliveryYamlNotice}</p>
                      <div className="inline-actions">
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void copyText('yaml', String(delivery.content.yaml))}
                        >
                          <Copy size={14} /> {copiedField === 'yaml' ? t.copied : t.copy}
                        </button>
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() =>
                            downloadYaml(
                              String(delivery.content.yaml),
                              String(delivery.content.subscription_id ?? 'export'),
                            )
                          }
                        >
                          <Download size={14} /> {t.downloadYaml}
                        </button>
                      </div>
                      <pre className="code-block yaml-preview">
                        {String(delivery.content.yaml).slice(0, 1200)}
                      </pre>
                    </div>
                  )}

                  {qrDataUrl && (
                    <div className="qr-panel">
                      <img
                        src={qrDataUrl}
                        alt={t.localQrAlt}
                        width={220}
                        height={220}
                        data-testid="delivery-qr-img"
                      />
                      <p className="muted-text">{t.deliveryQrNotice}</p>
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>

        <footer className="dialog-footer">
          {phase === 'preview' || phase === 'committing' ? (
            <>
              <button type="button" className="btn" onClick={handleClose} disabled={phase === 'committing'}>
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn primary"
                data-testid="confirm-commit-btn"
                disabled={!confirmed || phase === 'committing'}
                onClick={() => void handleCommit()}
              >
                {phase === 'committing' ? t.committing : t.confirm}
              </button>
            </>
          ) : (
            <button type="button" className="btn primary" onClick={handleClose}>
              {t.close}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  )
}
