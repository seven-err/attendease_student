import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type {
  SemesterPenaltySummary,
  PenaltyDetailItem,
  PenaltyReason,
  AttendanceHistoryRecord,
} from '../../types/portal';
import { getSemesterPenaltySummary, getAttendanceHistory } from '../../lib/api';
import {
  saveCachedPenaltyDetails,
  getCachedPenaltyDetails,
  saveCachedPenaltySummary,
  getCachedPenaltySummary,
  formatCacheTimestamp,
  formatTimeAgo,
} from '../../lib/offlineCache';
import { formatHistoryDate, formatPeso } from '../attendance/AttendanceHistory';
import {
  CalendarRange,
  XCircle,
  AlertCircle,
  CheckCircle2,
  RotateCw,
  AlertTriangle,
  CloudOff,
  Clock,
  PhilippinePeso,
  UserX,
} from 'lucide-react';

const DETAIL_PAGE_SIZE = 50;
const MAX_DETAIL_PAGES = 10; // Safety cap: up to 500 history records scanned

const ABSENT_RATE_PHP = 50;
const LATE_RATE_PHP = 20;

export interface PenaltyPageProps {
  sessionToken: string | null;
  onSessionExpired: () => void;
  isOffline?: boolean;
}

/**
 * Derives a penalty entry from a history record's scan state so entries always
 * appear even when the backend hasn't stamped `penalty_php` (e.g. missing
 * time in / time out records, or older RPC versions without penalty tracking).
 *
 * Categories: Absent (never scanned), Late (unexcused), No Time In,
 * No Time Out. Amounts use the backend value when present, otherwise the
 * published rate card (Absent = PHP 50, Late = PHP 20; missing punches are
 * listed at PHP 0 for visibility).
 */
export function derivePenaltyFromRecord(record: AttendanceHistoryRecord): PenaltyDetailItem | null {
  const rawStatus = record.raw_status ?? null;
  const lateLabel = record.late_label ?? null;
  const hasTimeIn = Boolean(record.time_in);
  const hasTimeOut = Boolean(record.time_out);
  // Only ended sessions can accrue missing-punch penalties; unattended rows are
  // already past-dated by the backend.
  const sessionEnded =
    Boolean(record.is_unattended) ||
    record.session_status === 'Closed' ||
    record.session_status === 'Archived';
  const backendAmount =
    typeof record.penalty_php === 'number' && Number.isFinite(record.penalty_php) && record.penalty_php >= 0
      ? record.penalty_php
      : null;

  // Excused lates are explicitly not penalized
  if (rawStatus === 'Late (Excused)' || lateLabel === 'Late (Excused)') return null;

  let reason: PenaltyReason | null = null;
  if (rawStatus === 'Late' || lateLabel === 'Late') {
    reason = 'Late';
  } else if (rawStatus === 'Absent' || record.portal_status === 'Absent' || record.is_unattended) {
    reason = 'Absence';
  } else if (sessionEnded && !hasTimeIn && !hasTimeOut) {
    reason = 'Absence';
  } else if (sessionEnded && !hasTimeIn && hasTimeOut) {
    reason = 'No Time In';
  } else if (sessionEnded && hasTimeIn && !hasTimeOut) {
    reason = 'No Time Out';
  }

  if (!reason) return null;

  const fallbackAmount =
    reason === 'Absence' ? ABSENT_RATE_PHP : reason === 'Late' ? LATE_RATE_PHP : 0;

  return {
    session_id: record.session_id,
    session_title: record.session_title,
    main_session_name: record.main_session_name ?? null,
    date: record.date,
    start_time: record.start_time ?? null,
    time_in: record.time_in ?? null,
    time_out: record.time_out ?? null,
    session_status: record.session_status ?? null,
    raw_status: rawStatus,
    is_late: Boolean(record.is_late),
    late_label: lateLabel,
    is_unattended: Boolean(record.is_unattended),
    penalty_php: backendAmount ?? fallbackAmount,
    reason,
  };
}

/**
 * Keeps itemized details aligned with the semester-scoped summary total.
 */
function isWithinPeriod(item: PenaltyDetailItem, summary: SemesterPenaltySummary | null): boolean {
  if (!summary?.period_start || !summary?.period_end || !item.date) return true;
  return item.date >= summary.period_start && item.date <= summary.period_end;
}

interface PenaltyBucket {
  count: number;
  subtotal: number;
}

interface PenaltyTotals {
  absence: PenaltyBucket;
  late: PenaltyBucket;
  noTimeIn: PenaltyBucket;
  noTimeOut: PenaltyBucket;
  grand: number;
}

function computeTotals(items: PenaltyDetailItem[]): PenaltyTotals {
  const totals: PenaltyTotals = {
    absence: { count: 0, subtotal: 0 },
    late: { count: 0, subtotal: 0 },
    noTimeIn: { count: 0, subtotal: 0 },
    noTimeOut: { count: 0, subtotal: 0 },
    grand: 0,
  };

  for (const item of items) {
    const bucket =
      item.reason === 'Late'
        ? totals.late
        : item.reason === 'No Time In'
          ? totals.noTimeIn
          : item.reason === 'No Time Out'
            ? totals.noTimeOut
            : totals.absence;
    bucket.count += 1;
    bucket.subtotal += item.penalty_php || 0;
    totals.grand += item.penalty_php || 0;
  }

  return totals;
}

export const PenaltyPage: React.FC<PenaltyPageProps> = ({
  sessionToken,
  onSessionExpired,
  isOffline = false,
}) => {
  const [summary, setSummary] = useState<SemesterPenaltySummary | null>(null);
  const [details, setDetails] = useState<PenaltyDetailItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [detailsIncomplete, setDetailsIncomplete] = useState(false);
  const [isFromCache, setIsFromCache] = useState<boolean>(false);
  const [cacheTimestamp, setCacheTimestamp] = useState<number | null>(null);

  // Concurrency guard to prevent duplicate in-flight loads
  const isFetchingRef = useRef<boolean>(false);
  const requestGenerationRef = useRef(0);
  const onSessionExpiredRef = useRef(onSessionExpired);
  onSessionExpiredRef.current = onSessionExpired;
  // Track active token to discard stale responses after logout/session reset
  const activeTokenRef = useRef<string | null>(sessionToken);
  activeTokenRef.current = sessionToken;
  // Prevent state updates after unmount
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  /**
   * Loads the semester penalty summary plus the itemized penalty details
   * (history records carrying a penalty within the semester window).
   */
  const loadPenalties = useCallback(
    async (isManualRefresh = false) => {
      if (!sessionToken || isFetchingRef.current) return;

      const requestToken = sessionToken;
      const generation = requestGenerationRef.current;
      isFetchingRef.current = true;

      if (isManualRefresh) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setError(null);

      // Offline: serve sanitized sessionStorage caches without fabricating data
      if (isOffline) {
        const cachedSummary = getCachedPenaltySummary();
        const cachedDetails = getCachedPenaltyDetails();
        if (isMountedRef.current && activeTokenRef.current === requestToken) {
          if (cachedSummary) setSummary(cachedSummary.summary);
          if (cachedDetails) setDetails(cachedDetails.items);
          setIsFromCache(true);
          setCacheTimestamp(cachedDetails?.fetchedAt ?? cachedSummary?.fetchedAt ?? null);
          setIsLoading(false);
          setIsRefreshing(false);
        }
        isFetchingRef.current = false;
        return;
      }

      try {
        // 1. Semester summary (authoritative totals)
        const summaryResponse = await getSemesterPenaltySummary(requestToken);
        if (!isMountedRef.current || activeTokenRef.current !== requestToken || generation !== requestGenerationRef.current) {
          return;
        }

        if (summaryResponse.status === 'session_expired') {
          onSessionExpiredRef.current();
          return;
        }

        let loadedSummary: SemesterPenaltySummary | null = null;
        if (summaryResponse.status === 'ok' && summaryResponse.summary) {
          loadedSummary = summaryResponse.summary;
          setSummary(loadedSummary);
          setIsFromCache(false);
          saveCachedPenaltySummary(loadedSummary);
        }
        if (!loadedSummary) setSummary(null);

        // 2. Itemized details: scan history pages and derive entries from each
        // record's status (Absent / Late / No Time In / No Time Out) so the
        // list renders even when the backend hasn't stamped penalty_php.
        const collected: PenaltyDetailItem[] = [];
        let totalCount = Number.POSITIVE_INFINITY;
        let offset = 0;
        let historyOk = false;

        for (let page = 0; page < MAX_DETAIL_PAGES && offset < totalCount; page++) {
          const historyResponse = await getAttendanceHistory(requestToken, DETAIL_PAGE_SIZE, offset);
          if (!isMountedRef.current || activeTokenRef.current !== requestToken || generation !== requestGenerationRef.current) {
            return;
          }

          if (historyResponse.status === 'session_expired') {
            onSessionExpiredRef.current();
            return;
          }

          if (historyResponse.status !== 'ok') break;

          historyOk = true;

          totalCount =
            typeof historyResponse.total_count === 'number'
              ? historyResponse.total_count
              : offset + (historyResponse.records?.length || 0);

          for (const record of historyResponse.records || []) {
            const entry = derivePenaltyFromRecord(record);
            if (entry) {
              collected.push(entry);
            }
          }

          offset += DETAIL_PAGE_SIZE;
        }

        if (isMountedRef.current && activeTokenRef.current === requestToken && generation === requestGenerationRef.current) {
          // Neither the summary RPC nor history returned usable data — fall
          // back to cached copies, or surface a retry error instead of a
          // misleading "no penalties" state.
          if (!loadedSummary && !historyOk) {
            const cachedSummary = getCachedPenaltySummary();
            const cachedDetails = getCachedPenaltyDetails();
            if (cachedSummary || cachedDetails) {
              if (cachedSummary) setSummary(cachedSummary.summary);
              if (cachedDetails) setDetails(cachedDetails.items);
              setIsFromCache(true);
              setCacheTimestamp(cachedDetails?.fetchedAt ?? cachedSummary?.fetchedAt ?? null);
              setError(null);
            } else {
              setError('Unable to load your penalty details. Check your connection and try again.');
            }
            return;
          }

          // Keep the itemized list consistent with the semester-scoped total
          const scoped = collected.filter((item) => isWithinPeriod(item, loadedSummary));
          scoped.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

          setDetails(scoped);
          setDetailsIncomplete(offset < totalCount);
          if (offset >= totalCount) saveCachedPenaltyDetails(scoped);
          setIsFromCache(false);
          setCacheTimestamp(Date.now());
          setError(null);
        }
      } catch {
        if (isMountedRef.current && activeTokenRef.current === requestToken && generation === requestGenerationRef.current) {
          // Network/server failure: fall back to cached copies when available
          const cachedSummary = getCachedPenaltySummary();
          const cachedDetails = getCachedPenaltyDetails();
          if (cachedSummary || cachedDetails) {
            if (cachedSummary) setSummary(cachedSummary.summary);
            if (cachedDetails) setDetails(cachedDetails.items);
            setIsFromCache(true);
            setCacheTimestamp(cachedDetails?.fetchedAt ?? cachedSummary?.fetchedAt ?? null);
            setError(null);
          } else {
            setError('Unable to load your penalty details. Check your connection and try again.');
          }
        }
      } finally {
        if (isMountedRef.current && generation === requestGenerationRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
          isFetchingRef.current = false;
        }
      }
    },
    [sessionToken, isOffline]
  );

  // Initial load + reload when connectivity or session changes
  useEffect(() => {
    requestGenerationRef.current += 1;
    isFetchingRef.current = false;
    setDetailsIncomplete(false);
    if (sessionToken) {
      loadPenalties(false);
    } else {
      setSummary(null);
      setDetails([]);
      setIsLoading(false);
    }
    return () => { requestGenerationRef.current += 1; };
  }, [sessionToken, isOffline, loadPenalties]);

  const handleRefresh = useCallback(() => {
    if (!isLoading && !isRefreshing) {
      loadPenalties(true);
    }
  }, [isLoading, isRefreshing, loadPenalties]);

  const totals = computeTotals(details);

  /**
   * The penalty-summary RPC can be unavailable on older database revisions.
   * When that happens, synthesize the hero-card numbers from the itemized
   * entries read from attendance history so penalties remain visible instead
   * of hiding behind a "no information" placeholder.
   */
  const isSyntheticSummary = !summary && details.length > 0;
  const effectiveSummary = useMemo<SemesterPenaltySummary | null>(() => {
    if (summary) return summary;
    if (!isSyntheticSummary) return null;
    const dates = details.map((item) => item.date || '').filter(Boolean);
    return {
      total_penalty_php: totals.grand,
      absent_count: totals.absence.count,
      late_count: totals.late.count,
      recorded_sessions_count: 0,
      total_sessions_count: details.length,
      period_start: dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : undefined,
      period_end: dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : undefined,
    };
  }, [summary, isSyntheticSummary, details, totals]);

  const totalPenalty = effectiveSummary?.total_penalty_php ?? 0;
  const hasPenalties = totalPenalty > 0 || details.length > 0;
  const semesterTitle = [
    effectiveSummary?.semester_label,
    effectiveSummary?.academic_year ? `AY ${effectiveSummary.academic_year}` : null,
  ]
    .filter(Boolean)
    .join(' • ');

  return (
    <div className="penalty-page-container" aria-label="Penalty Dashboard">
      {/* Section Header */}
      <header className="history-section-header">
        <div className="history-header-titles">
          <span className="history-eyebrow"><PhilippinePeso size={15} aria-hidden="true" /> Attendance penalties</span>
          <h2 className="history-title">Penalties</h2>
          <p className="history-description">Review your recorded charges and attendance details.</p>
        </div>

        <div className="history-header-actions">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isLoading || isRefreshing}
            className={`refresh-btn ${isRefreshing ? 'is-refreshing' : ''} ${isOffline ? 'is-offline-btn' : ''}`}
            aria-label={isRefreshing ? 'Updating penalties' : 'Refresh penalties'}
            title={isOffline ? "You're offline" : 'Refresh penalty details'}
          >
            <RotateCw size={16} className={isRefreshing ? 'spin-animation' : ''} aria-hidden="true" />
            <span className="refresh-label">{isRefreshing ? 'Updating...' : 'Refresh'}</span>
          </button>
        </div>
      </header>

      {/* Offline indicator */}
      {(isFromCache || isOffline) && hasPenalties && (
        <div className="today-offline-indicator" role="status" aria-live="polite">
          <div className="offline-indicator-left">
            <CloudOff size={14} className="offline-indicator-icon" aria-hidden="true" />
            <span className="offline-indicator-text">{isOffline ? "You're offline — showing your saved penalty summary" : 'Showing your last available penalty summary'}</span>
          </div>
          {cacheTimestamp && (
            <span className="offline-indicator-time">
              Last updated: {formatCacheTimestamp(cacheTimestamp)} ({formatTimeAgo(cacheTimestamp)})
            </span>
          )}
        </div>
      )}

      {/* State 1: Loading skeleton */}
      {isLoading ? (
        <>
          <div className="card penalty-summary-card skeleton-penalty-card" aria-busy="true" aria-label="Loading your penalty summary">
            <div className="skeleton-line skeleton-title shimmer" />
            <div className="skeleton-line skeleton-subtitle shimmer" />
          </div>
          <div className="card penalty-details-card" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="penalty-detail-item">
                <div className="skeleton-line shimmer" style={{ width: '55%' }} />
                <div className="skeleton-box shimmer" style={{ width: 64, height: 22 }} />
              </div>
            ))}
          </div>
        </>
      ) : error ? (
        /* State 2: Error with retry */
        <div className="card attendance-error-card" role="alert">
          <div className="error-icon-wrapper">
            <AlertTriangle size={24} className="text-warning" aria-hidden="true" />
          </div>
          <div className="error-content">
            <h3 className="error-title">Unable to load penalties</h3>
            <p className="error-description">{error}</p>
          </div>
          <button type="button" onClick={handleRefresh} disabled={isRefreshing} className="btn btn-primary retry-btn">
            <RotateCw size={14} className={isRefreshing ? 'spin-animation' : ''} aria-hidden="true" />
            <span>{isRefreshing ? 'Retrying...' : 'Try Again'}</span>
          </button>
        </div>
      ) : !effectiveSummary ? (
        /* State 3: Summary unavailable */
        <div className="card history-empty-card" role="region" aria-label="Penalty summary unavailable">
          <div className="empty-icon-halo">
            <PhilippinePeso size={28} className="text-accent" aria-hidden="true" />
          </div>
          <h3 className="empty-heading">{isOffline ? 'Penalty records unavailable offline' : 'No penalty information yet'}</h3>
          <p className="empty-subtext">{isOffline ? 'Connect to the internet to load your penalty records.' : "Your penalty summary isn't available right now. Tap Refresh to check again."}</p>
        </div>
      ) : (
        <>
          {/* Total Penalty Hero */}
          <section
            className={`card penalty-summary-card ${totalPenalty > 0 ? 'has-penalty' : 'no-penalty'}`}
            role="region"
            aria-label={isSyntheticSummary ? 'Penalty total for loaded records' : 'Total penalty for this semester'}
          >
            <div className="penalty-summary-header">
              <div className="penalty-semester-meta">
                <span className="penalty-semester-badge">
                  <CalendarRange size={13} aria-hidden="true" />
                  <span>
                    {semesterTitle || (isSyntheticSummary ? 'Loaded attendance records' : 'This Semester')}
                  </span>
                </span>
                {isFromCache && <span className="penalty-cache-note">(saved copy)</span>}
              </div>
              {effectiveSummary.period_start && effectiveSummary.period_end && (
                <span className="penalty-period-range">
                  {formatHistoryDate(effectiveSummary.period_start)} &ndash;{' '}
                  {formatHistoryDate(effectiveSummary.period_end)}
                </span>
              )}
            </div>

            <div className="penalty-summary-body">
              <div className="penalty-total-block">
                <span className="penalty-total-label">
                  <PhilippinePeso size={14} aria-hidden="true" />
                  Total Penalty
                </span>
                <span className="penalty-total-value" aria-live="polite">
                  {formatPeso(totalPenalty)}
                </span>
                <span className="penalty-total-hint">
                  {isSyntheticSummary ? 'Total for the loaded records below.' : totalPenalty > 0
                    ? 'Review the recorded charges in the breakdown below.'
                    : "You're all clear — no penalties this semester."}
                </span>
              </div>

              <div className="penalty-stats-grid" role="list" aria-label="Penalty breakdown">
                <div className="penalty-stat penalty-stat-absent" role="listitem">
                  <XCircle size={15} aria-hidden="true" />
                  <span className="penalty-stat-value">{effectiveSummary.absent_count}</span>
                  <span className="penalty-stat-label">Absences</span>
                </div>
                <div className="penalty-stat penalty-stat-late" role="listitem">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span className="penalty-stat-value">{effectiveSummary.late_count}</span>
                  <span className="penalty-stat-label">Lates</span>
                </div>
                {isSyntheticSummary ? (
                  <div className="penalty-stat penalty-stat-nopunch" role="listitem">
                    <UserX size={15} aria-hidden="true" />
                    <span className="penalty-stat-value">
                      {totals.noTimeIn.count + totals.noTimeOut.count}
                    </span>
                    <span className="penalty-stat-label">No Punches</span>
                  </div>
                ) : (
                  <div className="penalty-stat penalty-stat-clean" role="listitem">
                    <CheckCircle2 size={15} aria-hidden="true" />
                    <span className="penalty-stat-value">{effectiveSummary.recorded_sessions_count}</span>
                  <span className="penalty-stat-label">Recorded</span>
                  </div>
                )}
              </div>
            </div>
          </section>

          {detailsIncomplete && (
            <p className="penalty-partial-notice" role="status">Some event details could not be loaded. The breakdown below may be incomplete; refresh to try again.</p>
          )}

          {/* Itemized Details */}
          {details.length > 0 ? (
            <section className="card penalty-details-card" role="region" aria-label="Itemized penalty details">
              <header className="penalty-details-header">
                <h3 className="penalty-details-title">
                  <PhilippinePeso size={15} aria-hidden="true" />
                  Penalty Details
                </h3>
                <span className="penalty-details-count-pill">
                  {details.length} {details.length === 1 ? 'Entry' : 'Entries'}
                </span>
              </header>

              <ul className="penalty-details-list">
                {details.map((item) => {
                  const pillClass =
                    item.reason === 'Late'
                      ? 'penalty-reason-late'
                      : item.reason === 'No Time In'
                        ? 'penalty-reason-notimein'
                        : item.reason === 'No Time Out'
                          ? 'penalty-reason-notimeout'
                          : 'penalty-reason-absent';
                  const reasonLabel =
                    item.reason === 'Absence' && item.is_unattended ? 'No Scan Recorded' : item.reason;
                  return (
                    <li key={item.session_id} className="penalty-detail-item">
                      <div className="penalty-detail-main">
                        <span className="penalty-detail-title">{item.session_title}</span>
                        <span className="penalty-detail-meta">
                          <CalendarRange size={11} aria-hidden="true" />
                          <time dateTime={item.date}>{formatHistoryDate(item.date)}</time>
                          <span className={`penalty-reason-pill ${pillClass}`}>{reasonLabel}</span>
                        </span>
                      </div>
                      <span
                        className={`penalty-detail-amount ${item.penalty_php <= 0 ? 'penalty-detail-amount-zero' : ''}`}
                        aria-label={`Penalty amount ${formatPeso(item.penalty_php)}`}
                      >
                        {item.penalty_php > 0 ? `+${formatPeso(item.penalty_php)}` : formatPeso(0)}
                      </span>
                    </li>
                  );
                })}
              </ul>

              {/* Computed subtotal breakdown per category */}
              <footer className="penalty-totals-footer">
                {totals.absence.count > 0 && (
                  <div className="penalty-total-row penalty-total-row-muted">
                    <span>
                      Absences ({totals.absence.count})
                    </span>
                    <span>{formatPeso(totals.absence.subtotal)}</span>
                  </div>
                )}
                {totals.late.count > 0 && (
                  <div className="penalty-total-row penalty-total-row-muted">
                    <span>
                      Lates ({totals.late.count})
                    </span>
                    <span>{formatPeso(totals.late.subtotal)}</span>
                  </div>
                )}
                {totals.noTimeIn.count > 0 && (
                  <div className="penalty-total-row penalty-total-row-muted">
                    <span>No Time In ({totals.noTimeIn.count})</span>
                    <span>{formatPeso(totals.noTimeIn.subtotal)}</span>
                  </div>
                )}
                {totals.noTimeOut.count > 0 && (
                  <div className="penalty-total-row penalty-total-row-muted">
                    <span>No Time Out ({totals.noTimeOut.count})</span>
                    <span>{formatPeso(totals.noTimeOut.subtotal)}</span>
                  </div>
                )}
                <div className="penalty-total-row penalty-total-row-grand" aria-live="polite">
                  <span>
                    <PhilippinePeso size={13} aria-hidden="true" />
                    Total Penalty
                  </span>
                  <span>{formatPeso(totalPenalty)}</span>
                </div>
              </footer>
            </section>
          ) : totalPenalty > 0 ? (
            /* Total exists but itemized entries couldn't be loaded — never
               show "all clear" when the summary reports a balance. */
            <section className="card history-empty-card" role="region" aria-label="Penalty details unavailable">
              <div className="empty-icon-halo">
                <PhilippinePeso size={28} className="text-accent" aria-hidden="true" />
              </div>
              <h3 className="empty-heading">
                You have {formatPeso(totalPenalty)} in penalties
              </h3>
              <p className="empty-subtext">
                The itemized breakdown couldn't be loaded right now. Refresh to view which sessions were penalized.
              </p>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="btn btn-secondary empty-refresh-btn"
              >
                <RotateCw size={14} className={isRefreshing ? 'spin-animation' : ''} aria-hidden="true" />
                <span>{isRefreshing ? 'Retrying...' : 'Load Details'}</span>
              </button>
            </section>
          ) : (
            /* All-clear empty state (summary exists but nothing penalized) */
            <section className="card history-empty-card" role="region" aria-label="No penalties recorded">
              <div className="empty-icon-halo empty-icon-success">
                <CheckCircle2 size={28} aria-hidden="true" />
              </div>
              <h3 className="empty-heading">No penalties recorded</h3>
              <p className="empty-subtext">
                No penalty charges are recorded for this period.
              </p>
            </section>
          )}

          {/* Rate card footnote */}
          {hasPenalties && (
            <p className="penalty-rate-note">
              <Clock size={12} aria-hidden="true" />
              Amounts follow the recorded penalty data. Excused lates are excluded; missing time in/out entries are shown for tracking.
            </p>
          )}
        </>
      )}
    </div>
  );
};
