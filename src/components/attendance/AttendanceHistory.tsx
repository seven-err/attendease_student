import React, { useState, useEffect, useCallback, useRef } from 'react';
import type { AttendanceHistoryRecord, SemesterPenaltySummary } from '../../types/portal';
import { getAttendanceHistory, getSemesterPenaltySummary } from '../../lib/api';
import {
  saveCachedHistoryPage,
  getCachedHistoryPage,
  clearCachedHistoryPages,
  saveCachedPenaltySummary,
  getCachedPenaltySummary,
} from '../../lib/offlineCache';
import { AttendanceStatus } from './AttendanceStatus';
import { AttendanceTimeRow, formatAttendanceTime } from './AttendanceTimeRow';
import { IS_PENALTIES_ENABLED } from '../../config/features';
import {
  Calendar,
  Clock,
  RotateCw,
  AlertTriangle,
  History,
  FileQuestion,
  WifiOff,
  Coins,
  CalendarRange,
  XCircle,
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  X,
} from 'lucide-react';

export { formatAttendanceTime };

export interface AttendanceHistoryProps {
  sessionToken: string | null;
  onSessionExpired: () => void;
  className?: string;
  onReportIssue?: (session: { sessionId: string; sessionTitle: string; date?: string }) => void;
  isOffline?: boolean;
}

const DEFAULT_PAGE_SIZE = 5;

/**
 * Formats a YYYY-MM-DD date string into human-readable format, e.g., "Friday, Aug 21, 2026".
 */
export function formatHistoryDate(dateStr?: string | null): string {
  if (!dateStr) return '—';
  try {
    const parts = dateStr.split('-').map(Number);
    if (parts.length === 3 && !parts.some(isNaN)) {
      const [year, month, day] = parts;
      const dt = new Date(year, month - 1, day);
      if (!isNaN(dt.getTime())) {
        return dt.toLocaleDateString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        });
      }
    }
    const dt = new Date(dateStr);
    if (!isNaN(dt.getTime())) {
      return dt.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    }
  } catch {
    return dateStr;
  }
  return dateStr;
}

/**
 * Formats "HH:MM:SS" or "HH:MM" schedule string into 12-hour format, e.g. "8:00 AM".
 */
export function formatScheduleTime(timeStr?: string | null): string | null {
  if (!timeStr) return null;
  try {
    const parts = timeStr.split(':').map(Number);
    if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
      const dummy = new Date();
      dummy.setHours(parts[0], parts[1], 0, 0);
      return dummy.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    }
    const d = new Date(timeStr);
    if (!isNaN(d.getTime())) {
      return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Formats a PHP amount, e.g. 50 -> "₱50", 1234.5 -> "₱1,234.50".
 */
export function formatPeso(amount?: number | null): string {
  const value = typeof amount === 'number' && !isNaN(amount) ? amount : 0;
  const hasCents = Math.round(value * 100) % 100 !== 0;
  return `₱${value.toLocaleString('en-PH', {
    minimumFractionDigits: hasCents ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Human label for why a record carries a penalty.
 */
function describePenalty(record: AttendanceHistoryRecord): string | null {
  if (!record.penalty_php || record.penalty_php <= 0) return null;
  if (record.raw_status === 'Late') return 'Late';
  return 'Absence';
}

function HistoryEventDetails({ record, onClose }: { record: AttendanceHistoryRecord; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialogRef.current?.showModal(); }, []);
  const timestamp = (value?: string | null) => formatAttendanceTime(value)
    ? new Date(value!).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'Not recorded';

  return (
    <dialog
      ref={dialogRef}
      className="history-event-dialog"
      aria-labelledby="history-event-title"
      aria-describedby="history-event-description"
      onClose={onClose}
      onClick={(event) => { if (event.target === event.currentTarget) dialogRef.current?.close(); }}
    >
      <header className="history-event-header">
        <span className="history-eyebrow"><Calendar size={15} aria-hidden="true" /> Event details</span>
        <button type="button" className="history-event-close" aria-label="Close event details" onClick={() => dialogRef.current?.close()}>
          <X size={20} aria-hidden="true" />
        </button>
        <h2 id="history-event-title">{record.session_title}</h2>
        {record.main_session_name && record.main_session_name !== record.session_title && (
          <p className="history-event-parent">{record.main_session_name}</p>
        )}
      </header>
      <div className="history-event-body">
        <section aria-label="Event description">
          <h3>About this event</h3>
          <p id="history-event-description">{record.session_description || 'No event description was provided.'}</p>
        </section>
        <dl className="history-event-facts">
          <div><dt>Created by</dt><dd>{record.created_by_name?.trim() || 'Not provided'}</dd></div>
          {record.created_by_department?.trim() && <div><dt>Organizer department</dt><dd>{record.created_by_department.trim()}</dd></div>}
          <div><dt>Event date</dt><dd>{formatHistoryDate(record.date)}</dd></div>
          <div><dt>Event status</dt><dd>{record.session_status || 'Not provided'}</dd></div>
          <div><dt>Scheduled start</dt><dd>{formatScheduleTime(record.start_time) || 'Not provided'}</dd></div>
          <div><dt>Scheduled end</dt><dd>{formatScheduleTime(record.end_time) || 'Not provided'}</dd></div>
        </dl>
        <section className="history-event-attendance" aria-label="Your event attendance">
          <h3>Your attendance</h3>
          <AttendanceStatus portalStatus={record.portal_status} timeIn={record.time_in} timeOut={record.time_out} isLate={record.is_late} lateLabel={record.late_label} />
          <dl className="history-event-facts">
            <div><dt>Time in</dt><dd>{timestamp(record.time_in)}</dd></div>
            <div><dt>Time out</dt><dd>{timestamp(record.time_out)}</dd></div>
          </dl>
          {record.is_unattended && <p>You were included in this session but no scan was recorded for you.</p>}
          {IS_PENALTIES_ENABLED && Boolean(record.penalty_php) && <p>Session penalty: {formatPeso(record.penalty_php)}</p>}
        </section>
      </div>
    </dialog>
  );
}

function HistorySkeleton({ count }: { count: number }) {
  return (
    <div className="history-skeleton-container" role="status" aria-busy="true" aria-label="Loading attendance records">
      <span className="sr-only">Loading attendance records…</span>
      {Array.from({ length: count }, (_, index) => (
        <div className="skeleton-card" key={index} aria-hidden="true">
          <div className="skeleton-line skeleton-header-badge shimmer" />
          <div className="skeleton-line skeleton-title shimmer" />
          <div className="skeleton-line skeleton-subtitle shimmer" />
          <div className="skeleton-time-row">
            <div className="skeleton-box shimmer" />
            <div className="skeleton-box shimmer" />
          </div>
        </div>
      ))}
    </div>
  );
}

export const AttendanceHistory: React.FC<AttendanceHistoryProps> = ({
  sessionToken,
  onSessionExpired,
  className = '',
  onReportIssue,
  isOffline = false,
}) => {
  const [initialCache] = useState(() => sessionToken ? getCachedHistoryPage(1, DEFAULT_PAGE_SIZE) : null);
  const [records, setRecords] = useState<AttendanceHistoryRecord[]>(initialCache?.records ?? []);
  const [totalCount, setTotalCount] = useState<number>(initialCache?.totalCount ?? 0);
  const [page, setPage] = useState<number>(1);
  const [isLoadingInitial, setIsLoadingInitial] = useState<boolean>(Boolean(sessionToken) && !initialCache);
  const [isPaginating, setIsPaginating] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<AttendanceHistoryRecord | null>(null);

  // Semester penalty summary state
  const [penaltySummary, setPenaltySummary] = useState<SemesterPenaltySummary | null>(null);
  const [isPenaltyLoading, setIsPenaltyLoading] = useState<boolean>(IS_PENALTIES_ENABLED);
  const [isPenaltyFromCache, setIsPenaltyFromCache] = useState<boolean>(false);

  // Offline caching states
  const [isPageUncachedOffline, setIsPageUncachedOffline] = useState<boolean>(false);
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);

  // Concurrency guard ref to prevent duplicate in-flight requests
  const isFetchingRef = useRef<boolean>(false);
  const requestGenerationRef = useRef(0);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const onSessionExpiredRef = useRef(onSessionExpired);
  onSessionExpiredRef.current = onSessionExpired;
  // Track active token to discard stale responses on session reset
  const activeTokenRef = useRef<string | null>(sessionToken);
  activeTokenRef.current = sessionToken;
  // Mount state tracking to prevent state updates after unmount
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const totalPages = Math.max(1, Math.ceil(totalCount / DEFAULT_PAGE_SIZE));

  /**
   * Fetches the cumulative semester penalty summary with offline fallback.
   */
  const fetchPenaltySummary = useCallback(async () => {
    if (!sessionToken) return;

    // Penalties feature is disabled — skip the fetch entirely
    if (!IS_PENALTIES_ENABLED) {
      setIsPenaltyLoading(false);
      return;
    }

    setIsPenaltyLoading(true);

    if (isOffline) {
      const cached = getCachedPenaltySummary();
      if (isMountedRef.current) {
        if (cached) {
          setPenaltySummary(cached.summary);
          setIsPenaltyFromCache(true);
        }
        setIsPenaltyLoading(false);
      }
      return;
    }

    const response = await getSemesterPenaltySummary(sessionToken);

    if (!isMountedRef.current || activeTokenRef.current !== sessionToken) return;

    if (response.status === 'ok') {
      if (response.summary) {
        setPenaltySummary(response.summary);
        setIsPenaltyFromCache(false);
        saveCachedPenaltySummary(response.summary);
      }
    } else if (response.status === 'session_expired') {
      onSessionExpiredRef.current();
      return;
    } else {
      const cached = getCachedPenaltySummary();
      if (cached) {
        setPenaltySummary(cached.summary);
        setIsPenaltyFromCache(true);
      }
    }

    setIsPenaltyLoading(false);
  }, [sessionToken, isOffline]);

  // Cached batches render immediately; stale batches refresh without hiding them.
  const fetchPage = useCallback(
    async (targetPage: number, isInitial = false, forceRefresh = false) => {
      if (!sessionToken || isFetchingRef.current) return;
      const generation = requestGenerationRef.current;
      isFetchingRef.current = true;
      setError(null);
      setIsPageUncachedOffline(false);
      const offset = (targetPage - 1) * DEFAULT_PAGE_SIZE;
      const applyRecords = (incoming: AttendanceHistoryRecord[], count: number) => {
        setRecords((previous) => {
          const combined = targetPage === 1 ? incoming : [...previous.slice(0, offset), ...incoming];
          return [...new Map(combined.map((record) => [record.session_id, record])).values()];
        });
        setTotalCount(count);
        setPage(targetPage);
      };
      const cached = getCachedHistoryPage(targetPage, DEFAULT_PAGE_SIZE);
      if (cached && (!forceRefresh || isOffline)) {
        applyRecords(cached.records, cached.totalCount);
        setIsLoadingInitial(false);
        if (!cached.isStale || isOffline) {
          isFetchingRef.current = false;
          return;
        }
      }

      if (isOffline) {
        if (isInitial) {
          setRecords([]);
          setTotalCount(0);
        }
        setIsPageUncachedOffline(true);
        setIsLoadingInitial(false);
        isFetchingRef.current = false;
        return;
      }

      const needsInitialSkeleton = isInitial && !cached;
      if (needsInitialSkeleton) setRecords([]);
      setIsLoadingInitial(needsInitialSkeleton);
      setIsPaginating(targetPage > 1 && !cached);
      setIsRefreshing(!needsInitialSkeleton && (targetPage === 1 || Boolean(cached)));

      try {
        const response = await getAttendanceHistory(sessionToken, DEFAULT_PAGE_SIZE, offset);
        if (!isMountedRef.current || generation !== requestGenerationRef.current || activeTokenRef.current !== sessionToken) return;

        if (response.status === 'ok') {
          const incoming = response.records || [];
          applyRecords(incoming, response.total_count ?? offset + incoming.length);
          // New first-page records can shift every subsequent page's offsets.
          if (targetPage === 1) clearCachedHistoryPages();
          saveCachedHistoryPage(targetPage, DEFAULT_PAGE_SIZE, incoming, response.total_count ?? offset + incoming.length);
        } else if (response.status === 'session_expired') {
          onSessionExpiredRef.current();
        } else if (cached) {
          applyRecords(cached.records, cached.totalCount);
        } else {
          setError('Unable to load attendance history. Check your connection and try again.');
        }
      } catch {
        if (isMountedRef.current && generation === requestGenerationRef.current && activeTokenRef.current === sessionToken) {
          setError('Unable to load attendance history. Check your connection and try again.');
        }
      } finally {
        if (isMountedRef.current && generation === requestGenerationRef.current) {
          setIsLoadingInitial(false);
          setIsPaginating(false);
          setIsRefreshing(false);
          isFetchingRef.current = false;
        }
      }
    },
    [sessionToken, isOffline]
  );

  useEffect(() => {
    requestGenerationRef.current += 1;
    isFetchingRef.current = false;
    setPage(1);
    setSelectedEvent(null);
    setError(null);
    setIsPaginating(false);
    setIsRefreshing(false);
    if (sessionToken) {
      void fetchPage(1, true);
      void fetchPenaltySummary();
    } else {
      setRecords([]);
      setTotalCount(0);
      setIsLoadingInitial(false);
      setIsPenaltyLoading(false);
    }
    return () => { requestGenerationRef.current += 1; };
  }, [sessionToken, fetchPage, fetchPenaltySummary]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || isLoadingInitial || isPaginating || isRefreshing || error || isPageUncachedOffline || page >= totalPages) return;
    if (typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry.isIntersecting) void fetchPage(page + 1);
    }, { root: target.closest('.app-main'), rootMargin: '200px 0px' });
    observer.observe(target);
    return () => { active = false; observer.disconnect(); };
  }, [fetchPage, page, totalPages, isLoadingInitial, isPaginating, isRefreshing, error, isPageUncachedOffline]);

  const handleRetry = () => {
    if (!isLoadingInitial && !isPaginating && !isRefreshing) {
      void fetchPage(records.length > 0 && page < totalPages ? page + 1 : 1, records.length === 0, true);
    }
  };

  const handleRefresh = () => {
    if (isOffline) {
      setOfflineNotice("You're offline. Connect to the internet to refresh your records.");
      setTimeout(() => setOfflineNotice(null), 3500);
      return;
    }
    if (!isLoadingInitial && !isPaginating && !isRefreshing) {
      void fetchPage(1, records.length === 0, true);
      fetchPenaltySummary();
    }
  };

  const totalPenalty = penaltySummary?.total_penalty_php ?? 0;
  const semesterTitle = [
    penaltySummary?.semester_label,
    penaltySummary?.academic_year ? `AY ${penaltySummary.academic_year}` : null,
  ]
    .filter(Boolean)
    .join(' • ');

  return (
    <div className={`attendance-history-container ${!IS_PENALTIES_ENABLED ? 'penalties-hidden' : ''} ${className}`} aria-label="Attendance History Dashboard">
      {/* Section Header */}
      <header className="history-section-header">
        <div className="history-header-titles">
          <span className="history-eyebrow"><History size={15} aria-hidden="true" /> Your records</span>
          <h2 className="history-title">Attendance History</h2>
          <p className="history-description">Look back on your sessions and check-in times.</p>
          {totalCount > 0 && !isLoadingInitial && !isPageUncachedOffline && (
            <span className="history-total-count-pill" aria-label={`Total of ${totalCount} records`}>
              {totalCount} {totalCount === 1 ? 'Record' : 'Records'}
            </span>
          )}
        </div>

        <div className="history-header-actions">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isLoadingInitial || isPaginating || isRefreshing}
            className={`refresh-btn ${isRefreshing ? 'is-refreshing' : ''} ${isOffline ? 'is-offline-btn' : ''}`}
            aria-label={isRefreshing ? 'Updating history' : 'Refresh history'}
            title={isOffline ? "You're offline" : 'Refresh history records'}
          >
            <RotateCw size={16} className={isRefreshing ? 'spin-animation' : ''} aria-hidden="true" />
            <span className="refresh-label">{isRefreshing ? 'Updating...' : 'Refresh'}</span>
          </button>
        </div>
      </header>

      {/* Semester Penalty Summary — hidden until IS_PENALTIES_ENABLED (not available yet) */}
      {IS_PENALTIES_ENABLED ? (
        isPenaltyLoading ? (
        <div className="penalty-summary-card skeleton-penalty-card" aria-busy="true" aria-label="Loading your semester penalty summary">
          <div className="skeleton-line skeleton-title shimmer" />
          <div className="skeleton-line skeleton-subtitle shimmer" />
        </div>
      ) : penaltySummary ? (
        <section
          className={`card penalty-summary-card ${totalPenalty > 0 ? 'has-penalty' : 'no-penalty'}`}
          role="region"
          aria-label="Total penalty for this semester"
        >
          <div className="penalty-summary-header">
            <div className="penalty-semester-meta">
              <span className="penalty-semester-badge">
                <CalendarRange size={13} aria-hidden="true" />
                <span>{semesterTitle || 'This Semester'}</span>
              </span>
              {isPenaltyFromCache && (
                <span className="penalty-cache-note">(saved copy)</span>
              )}
            </div>
            <span className="penalty-period-range">
              {formatHistoryDate(penaltySummary.period_start)} &ndash; {formatHistoryDate(penaltySummary.period_end)}
            </span>
          </div>

          <div className="penalty-summary-body">
            <div className="penalty-total-block">
              <span className="penalty-total-label">
                <Coins size={14} aria-hidden="true" />
                Total Penalty
              </span>
              <span className="penalty-total-value" aria-live="polite">
                {formatPeso(totalPenalty)}
              </span>
              <span className="penalty-total-hint">
                {totalPenalty > 0
                  ? 'Settle with the finance office to avoid clearance holds.'
                  : "You're all clear — no penalties this semester."}
              </span>
            </div>

            <div className="penalty-stats-grid" role="list" aria-label="Penalty breakdown">
              <div className="penalty-stat penalty-stat-absent" role="listitem">
                <XCircle size={15} aria-hidden="true" />
                <span className="penalty-stat-value">{penaltySummary.absent_count}</span>
                <span className="penalty-stat-label">Absences</span>
              </div>
              <div className="penalty-stat penalty-stat-late" role="listitem">
                <AlertCircle size={15} aria-hidden="true" />
                <span className="penalty-stat-value">{penaltySummary.late_count}</span>
                <span className="penalty-stat-label">Lates</span>
              </div>
              <div className="penalty-stat penalty-stat-clean" role="listitem">
                <CheckCircle2 size={15} aria-hidden="true" />
                <span className="penalty-stat-value">{penaltySummary.recorded_sessions_count}</span>
                <span className="penalty-stat-label">On Time</span>
              </div>
            </div>
          </div>
        </section>
      ) : null
      ) : null}

      {/* Transient Offline Refresh Toast */}
      {offlineNotice && (
        <div className="offline-transient-toast" role="alert">
          <WifiOff size={13} aria-hidden="true" />
          <span>{offlineNotice}</span>
        </div>
      )}

      {isLoadingInitial && <HistorySkeleton count={DEFAULT_PAGE_SIZE} />}

      {/* State 2: Error State (with Retry action) */}
      {!isLoadingInitial && error && records.length === 0 && (
        <div className="card attendance-error-card" role="alert">
          <div className="error-icon-wrapper">
            <AlertTriangle size={24} className="text-warning" aria-hidden="true" />
          </div>
              <div className="error-content">
                <h3 className="error-title">Unable to load attendance history</h3>
                <p className="error-description">We couldn't reach the attendance server. Check your internet connection and try again.</p>
              </div>
              <button
                type="button"
                onClick={handleRetry}
                disabled={isPaginating}
                className="btn btn-primary retry-btn"
              >
                <RotateCw size={14} className={isPaginating ? 'spin-animation' : ''} aria-hidden="true" />
                <span>{isPaginating ? 'Retrying...' : 'Try Again'}</span>
              </button>
        </div>
      )}

      {/* State 3A: Offline Uncached Page Notice */}
      {!isLoadingInitial && isPageUncachedOffline && records.length === 0 && (
        <div className="card history-uncached-card" role="region" aria-label="Page unavailable offline">
          <div className="offline-empty-icon-halo">
            <WifiOff size={28} className="text-warning" aria-hidden="true" />
          </div>
          <h3 className="empty-heading">This page isn't available offline</h3>
          <p className="empty-subtext">
            These records haven't been saved on this device yet. Reconnect to the internet to view them. Pages you've opened before are saved automatically.
          </p>
          <div className="history-uncached-actions">
            {page > 1 && (
              <button
                type="button"
                onClick={() => fetchPage(1)}
                className="btn btn-secondary empty-refresh-btn"
              >
                <span>Back to First Page</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* State 3B: Normal Empty State (Zero records returned) */}
      {!isLoadingInitial && !error && !isPageUncachedOffline && records.length === 0 && (
        <div className="card history-empty-card" role="region" aria-label="No attendance records">
          <div className="empty-icon-halo">
            <History size={28} className="text-accent" aria-hidden="true" />
          </div>
          <h3 className="empty-heading">No past sessions yet</h3>
          <p className="empty-subtext">
            Your past sessions and recorded check-in times will appear here after your first attendance session.
          </p>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isPaginating}
            className="btn btn-secondary empty-refresh-btn"
          >
            <RotateCw size={14} className={isPaginating ? 'spin-animation' : ''} aria-hidden="true" />
            <span>Check for updates</span>
          </button>
        </div>
      )}

      {/* State 4: Paginated Records List */}
      {!isLoadingInitial && records.length > 0 && (
        <div className={`history-list-wrapper ${isPaginating ? 'history-list-paginating' : ''}`}>
          <div className="history-records-toolbar">
            <h3>Session records</h3>
          </div>
          <div className="history-records-list" role="feed" aria-label="Historical attendance sessions" aria-busy={isPaginating}>
            {records.map((record) => {
              const formattedDate = formatHistoryDate(record.date);
              const startTimeFormatted = formatScheduleTime(record.start_time);
              const endTimeFormatted = formatScheduleTime(record.end_time);
              const hasSchedule = startTimeFormatted || endTimeFormatted;
              const penaltyLabel = describePenalty(record);
              const isMissedSession = Boolean(record.is_unattended) ||
                (!record.time_in && !record.time_out && record.portal_status === 'Absent');

              return (
                <article key={record.session_id} className="card history-item-card">
                  <button
                    type="button"
                    className="history-card-open"
                    aria-label={`View event details for ${record.session_title}`}
                    aria-haspopup="dialog"
                    onClick={() => setSelectedEvent(record)}
                  />
                  {/* Top Bar: Date Badge + Authoritative Status */}
                  <div className="history-card-topbar">
                    <div className="history-date-chip">
                      <Calendar size={13} aria-hidden="true" />
                      <time dateTime={record.date}>{formattedDate}</time>
                    </div>
                    <AttendanceStatus
                      portalStatus={record.portal_status}
                      timeIn={record.time_in}
                      timeOut={record.time_out}
                      isLate={record.is_late}
                      lateLabel={record.late_label}
                      showHelp={false}
                    />
                  </div>

                  {/* Title & Parent Session */}
                  <div className="history-card-body">
                    <h3 className="history-session-title">{record.session_title}</h3>
                    {record.main_session_name &&
                      record.main_session_name.trim().toLowerCase() !== record.session_title.trim().toLowerCase() && (
                        <span className="history-parent-name">{record.main_session_name}</span>
                      )}

                    {/* Schedule info if available */}
                    {hasSchedule && (
                      <div className="history-schedule-meta">
                        <Clock size={12} aria-hidden="true" />
                        <span>
                          {startTimeFormatted || '—'} {endTimeFormatted ? `– ${endTimeFormatted}` : ''}
                        </span>
                        {record.session_status && (
                          <span className="history-status-pill">{record.session_status}</span>
                        )}
                      </div>
                    )}

                    {/* Missed-session explainer for targeted sessions with no scan */}
                    {isMissedSession && (
                      <p className="history-missed-note" role="note">
                        You were included in this session but no scan was recorded for you.
                      </p>
                    )}

                    {/* Description if provided */}
                    {record.session_description && (
                      <p className="history-description-text">{record.session_description}</p>
                    )}
                  </div>

                  {/* Time In & Time Out Row */}
                  <AttendanceTimeRow
                    timeIn={record.time_in}
                    timeOut={record.time_out}
                  />

                  {/* Penalty chip for this session */}
                  {IS_PENALTIES_ENABLED && penaltyLabel && (
                    <div className="history-penalty-row" role="note" aria-label={`Penalty for this session: ${formatPeso(record.penalty_php)} (${penaltyLabel})`}>
                      <Coins size={13} aria-hidden="true" />
                      <span className="history-penalty-amount">{formatPeso(record.penalty_php)}</span>
                      <span className="history-penalty-reason">&bull; {penaltyLabel}</span>
                    </div>
                  )}

                  <div className="history-card-details-hint" aria-hidden="true">
                    <span>View event details</span><ChevronRight size={15} />
                  </div>

                  {/* Report Discrepancy Action */}
                  {onReportIssue && (
                    <div className="history-card-footer">
                      <button
                        type="button"
                        onClick={() =>
                          onReportIssue({
                            sessionId: record.session_id,
                            sessionTitle: record.session_title,
                            date: formattedDate,
                          })
                        }
                        className="history-report-action-btn"
                        aria-label={`Report an attendance issue for ${record.session_title}`}
                      >
                        <FileQuestion size={13} aria-hidden="true" />
                        <span>Report Issue</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {isPaginating && <HistorySkeleton count={Math.min(DEFAULT_PAGE_SIZE, Math.max(1, totalCount - page * DEFAULT_PAGE_SIZE))} />}
          <div className="history-scroll-footer">
            <p className="history-loaded-count" role="status" aria-live="polite">
              Showing {records.length} of {totalCount} records
            </p>
            {error && <p className="history-load-error" role="alert">{error}</p>}
            {isPageUncachedOffline && <p role="status">Connect to the internet to load more records.</p>}
            {page < totalPages && (
              <button
                ref={loadMoreRef}
                type="button"
                className="btn btn-secondary history-load-more"
                onClick={() => fetchPage(page + 1)}
                disabled={isPaginating || isRefreshing || isPageUncachedOffline}
              >
                {isPaginating ? 'Loading records…' : error ? 'Try again' : 'Load more records'}
              </button>
            )}
          </div>
        </div>
      )}
      {selectedEvent && <HistoryEventDetails record={selectedEvent} onClose={() => setSelectedEvent(null)} />}
    </div>
  );
};
