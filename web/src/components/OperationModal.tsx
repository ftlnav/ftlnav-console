import { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, Download, Eye, RefreshCw } from 'lucide-react'
import { QRDisplay, SecretReveal } from '@dashboard-collections/framework/delivery'
import {
  Callout,
  CheckboxField,
  Modal,
  PlanSummaryList,
  StatusBadge,
} from '@dashboard-collections/framework/overlays'
import {
  api,
  ApiError,
  type DeliveryPayload,
  type OperationPlan,
  type OperationRecord,
} from '../api/client.ts'
import {
  formatSecretCountdown,
  translateActionSlug,
  translateDeliveryNotice,
  translatePlanSummary,
  translatePlanWarning,
  translateStatus,
  type ConsoleMessages,
} from '../i18n/messages.ts'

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
  const [deliveryCleared, setDeliveryCleared] = useState(false)
  const deliveryAbortRef = useRef<AbortController | null>(null)
  const deliveryGenRef = useRef(0)
  const planGenRef = useRef(0)

  const abortAndClearDelivery = useCallback((markCleared = true) => {
    deliveryGenRef.current += 1
    if (deliveryAbortRef.current) {
      deliveryAbortRef.current.abort()
      deliveryAbortRef.current = null
    }
    setDeliveryLoading(false)
    setDelivery(null)
    if (markCleared) setDeliveryCleared(true)
  }, [])

  const runPlan = useCallback(
    (req: PendingOperationRequest, ignoreRevisionGuard = false) => {
      const gen = ++planGenRef.current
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

      void api
        .planOperation(req.alias, {
          action: req.action,
          resource_id: req.resourceId,
          if_revision: ignoreRevisionGuard ? undefined : req.ifRevision,
          if_digest: ignoreRevisionGuard ? undefined : req.ifDigest,
          payload: req.payload ?? {},
        })
        .then(res => {
          if (planGenRef.current !== gen) return
          setPlan(res.plan)
          setIdempotencyKey(res.idempotency_key)
          setPhase('preview')
        })
        .catch(err => {
          if (planGenRef.current !== gen) return
          if (err instanceof ApiError) {
            setIsConflict(err.code === 'revision_conflict' || err.code === 'plan_expired')
            setIsNotSent(err.notSent)
            setErrorCode(err.code)
            setErrorText(err.message)
          } else {
            setErrorText(String(err))
          }
          setPhase('error')
        })
    },
    [abortAndClearDelivery],
  )

  useEffect(() => {
    if (!request) return
    runPlan(request, false)
    return () => {
      planGenRef.current += 1
    }
  }, [request, runPlan])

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

  const handleReplan = () => {
    onRefreshState?.()
    runPlan(request, true)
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
    } catch (err) {
      if (ctrl.signal.aborted || deliveryGenRef.current !== gen) return
      setErrorText(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      setPhase('error')
    } finally {
      if (deliveryAbortRef.current === ctrl) deliveryAbortRef.current = null
      if (deliveryGenRef.current === gen) setDeliveryLoading(false)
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

  const handleDownloadPilotBundle = (content: Record<string, unknown>) => {
    const bundle = {
      version: 1,
      type: 'pilot_pairing_bundle',
      invitation_id: content.invitation_id,
      hub_id: content.hub_id,
      hub_origin: content.hub_origin,
      hub_verify_key: content.hub_verify_key,
      hub_key_fingerprint: content.hub_key_fingerprint,
      carrier: content.carrier,
      expires_at: content.expires_at,
    }
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `ftlnav-pilot-pair-${String(content.invitation_id ?? operation?.operation_id ?? 'invite').slice(0, 8)}.ftlnav-pair`
    a.click()
    URL.revokeObjectURL(url)
  }

  const qrSource = delivery
    ? typeof delivery.content.url === 'string'
      ? delivery.content.url
      : typeof delivery.content.carrier === 'string'
        ? delivery.content.carrier
        : typeof delivery.content.invitation === 'string'
          ? JSON.stringify({
              hub_id: delivery.content.hub_id,
              origin: delivery.content.origin,
              invitation: delivery.content.invitation,
            })
          : ''
    : ''

  const actionLabel = translateActionSlug(request.action, t)
  const subtitle =
    actionLabel !== request.action
      ? `${request.alias} · ${actionLabel} (${request.action})`
      : `${request.alias} · ${request.action}`

  return (
    <Modal
      open={Boolean(request)}
      title={request.title}
      subtitle={subtitle}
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
              {phase === 'error' && isConflict && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleReplan}
                  data-testid="operation-replan-btn"
                >
                  <RefreshCw size={14} /> {t.replanBtn}
                </button>
              )}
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
      <div className="dc-modal-stack" data-testid="operation-modal">
        {phase === 'planning' && <p className="muted-text" role="status">{t.planning}</p>}

        {phase === 'committing' && <p className="muted-text" role="status">{t.committing}</p>}

        {phase === 'preview' && plan && (
          <>
            {plan.high_risk && <Callout tone="critical" title={t.highRiskLabel} />}

            <PlanSummaryList
              testId="operation-plan-summary"
              rows={[
                {
                  id: 'summary',
                  label: t.impactSummary,
                  value: translatePlanSummary(plan.impact.summary, t),
                },
                {
                  id: 'objects',
                  label: t.affectedObjects,
                  value: plan.impact.affected_objects.join(', ') || '—',
                  mono: true,
                },
                {
                  id: 'connections',
                  label: t.affectsConnections,
                  value: plan.impact.affects_connections ? t.yes : t.no,
                },
                {
                  id: 'restart',
                  label: t.requiresRestart,
                  value: plan.impact.requires_restart ? t.yes : t.no,
                },
                {
                  id: 'revision',
                  label: t.revision,
                  value: plan.expected_revision,
                  mono: true,
                },
              ]}
            />

            {plan.impact.warnings.length > 0 && (
              <Callout tone="warning" title={t.warnings}>
                <ul>
                  {plan.impact.warnings.map((w, i) => (
                    <li key={i}>{translatePlanWarning(w, t)}</li>
                  ))}
                </ul>
              </Callout>
            )}

            <CheckboxField
              variant="card"
              checked={confirmed}
              onChange={setConfirmed}
              label={t.confirmCheck}
              inputTestId="operation-confirm-checkbox"
              testId="operation-confirm-field"
            />
          </>
        )}

        {phase === 'error' && (
          <div className="dc-modal-stack" data-testid="operation-error">
            {isOutcomeUnknown ? (
              <Callout tone="warning" title={t.outcomeUnknownTitle} testId="outcome-unknown-banner">
                <p>{t.outcomeUnknownBody}</p>
              </Callout>
            ) : isNotSent ? (
              <Callout tone="critical" title={t.commitNotSentNotice} testId="commit-not-sent-banner">
                <p>{errorText}</p>
              </Callout>
            ) : (
              <Callout tone="critical">
                <p>{isConflict ? t.conflictRetry : errorText}</p>
              </Callout>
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
          <div className="dc-modal-stack" data-testid="operation-done">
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
              <div className="inline-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={deliveryLoading}
                  onClick={() => void handleRevealDelivery()}
                  data-testid="reveal-delivery-btn"
                >
                  <Eye size={14} /> {t.revealDelivery}
                </button>
              </div>
            )}
            {deliveryCleared && <p className="muted-text">{t.deliveryCleared}</p>}
            {delivery && (
              <div className="delivery-box" data-testid="delivery-secret-box">
                <Callout tone="info" title={t.deliveryTitle}>
                  <p>{translateDeliveryNotice(delivery.notice, t)}</p>
                </Callout>
                {typeof delivery.content.url === 'string' && (
                  <SecretReveal
                    label={t.deliverySubUrlLabel}
                    value={String(delivery.content.url)}
                    scopeKey={`op:${operation.operation_id}:url`}
                    autoClearSec={60}
                    clearOnBlur={false}
                    onClear={() => abortAndClearDelivery(true)}
                    hideLabel={t.deliveryHideClear}
                    copyLabel={t.copy}
                    copiedLabel={t.copied}
                    warningNotice={t.deliveryBearerWarning}
                    remainingLabel={sec => formatSecretCountdown(sec, t)}
                  />
                )}
                {typeof delivery.content.carrier === 'string' && (
                  <>
                    <SecretReveal
                      label={t.close === '关闭' ? 'Pilot 原生配对链接 (native-pairing-v1)' : 'Pilot Native Pairing v1 Carrier'}
                      value={String(delivery.content.carrier)}
                      scopeKey={`op:${operation.operation_id}:carrier`}
                      autoClearSec={60}
                      clearOnBlur={false}
                      onClear={() => abortAndClearDelivery(true)}
                      hideLabel={t.deliveryHideClear}
                      copyLabel={t.copy}
                      copiedLabel={t.copied}
                      remainingLabel={sec => formatSecretCountdown(sec, t)}
                    />
                    {typeof delivery.content.hub_verify_key === 'string' && (
                      <div className="inline-actions" style={{ flexWrap: 'wrap', gap: 8 }}>
                        <span className="muted-text">
                          {t.close === '关闭' ? 'Hub 密钥指纹' : 'Hub Key Fingerprint'}:{' '}
                          <code>{String(delivery.content.hub_key_fingerprint ?? '')}</code>
                        </span>
                        <button
                          type="button"
                          className="btn small primary"
                          onClick={() => handleDownloadPilotBundle(delivery.content)}
                          data-testid="download-pilot-pair-bundle-btn"
                        >
                          <Download size={13} />{' '}
                          {t.close === '关闭' ? '下载 .ftlnav-pair 配对包' : 'Download .ftlnav-pair Bundle'}
                        </button>
                      </div>
                    )}
                  </>
                )}
                {typeof delivery.content.invitation === 'string' && (
                  <SecretReveal
                    label={t.deliveryInvitationLabel}
                    value={String(delivery.content.invitation)}
                    scopeKey={`op:${operation.operation_id}:invitation`}
                    autoClearSec={60}
                    clearOnBlur={false}
                    onClear={() => abortAndClearDelivery(true)}
                    hideLabel={t.deliveryHideClear}
                    copyLabel={t.copy}
                    copiedLabel={t.copied}
                    remainingLabel={sec => formatSecretCountdown(sec, t)}
                  />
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
                {qrSource && (
                  <QRDisplay
                    value={qrSource}
                    quietZone={4}
                    sizePx={208}
                    label={t.localQrAlt}
                    downloadLabel={t.deliverySavePng}
                    downloadFilename={`ftlnav-qr-${operation.operation_id}.png`}
                    errorLabel={t.deliveryQrOverflowError}
                    notice={t.deliveryQrNotice}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
