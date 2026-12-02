'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CalendarDays,
  FileCheck2,
  History,
  MessageSquare,
  Sparkles,
} from 'lucide-react';
import type { Course, CourseAnalyticsItem, DashboardGradesResponse, ExamResult } from '@/app/types';
import { useStoredTarget } from '@/app/lib/use-stored-target';
import { resolveGradeRoute, formatGrade } from '@/app/lib/grade-router';
import {
  CourseGradesLineChart,
  getCourseKey,
  matchGradeToCourseKey,
  type CourseAverageBar,
} from '@/app/components/dashboard/CourseGradesLineChart';

interface HomeLearningDashboardProps {
  courses: Course[];
  grades: ExamResult[];
  userId?: number;
  latestResult?: ExamResult | null;
  analyzedAttemptIds?: Set<number>;
  onOpenQuizAnalysis?: (exam: ExamResult) => void;
  onOpenGradeHistory: () => void;
  onOpenCourse?: (course: Course) => void;
}

type CoursePerformance = {
  course: Course;
  grades: ExamResult[];
  average: number | null;
};

const scoreOf = (grade: ExamResult) => (grade.maxScore ? (grade.score / grade.maxScore) * 10 : 0);

const TARGET_STORAGE_KEY = 'homepage-average-target';

function formatScore(value: number | null) {
  return value === null ? '—' : value.toFixed(1);
}

function moduleLabel(itemModule?: string): string {
  const mod = (itemModule || '').toLowerCase();
  if (mod === 'assign') return 'Bài tập';
  if (mod === 'attendance' || mod.includes('attendance')) return 'Điểm danh';
  if (mod === 'quiz') return 'Kiểm tra';
  return 'Đầu điểm';
}

function isSameGrade(a: ExamResult, b: ExamResult): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (a.attemptId && b.attemptId && a.attemptId === b.attemptId) return true;
  return (
    a.courseId === b.courseId &&
    a.name === b.name &&
    (a.gradedAt ?? 0) === (b.gradedAt ?? 0)
  );
}

export function HomeLearningDashboard({
  courses,
  grades,
  userId,
  latestResult,
  analyzedAttemptIds,
  onOpenQuizAnalysis,
  onOpenGradeHistory,
}: HomeLearningDashboardProps) {
  const [target, saveTarget] = useStoredTarget(TARGET_STORAGE_KEY);
  const [selectedCourseKey, setSelectedCourseKey] = useState<string>('all');
  const [liveData, setLiveData] = useState<DashboardGradesResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const token = window.localStorage.getItem('moodleToken');
    fetch('/api/dashboard/grades?force=true', {
      cache: 'no-store',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async response => {
        const payload = (await response.json()) as DashboardGradesResponse;
        if (!cancelled && (response.ok || payload.mode === 'demo')) {
          setLiveData(payload);
        }
      })
      .catch(() => {
        // keep local grades if live sync fails
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const performances = useMemo<CoursePerformance[]>(
    () =>
      courses.map(course => {
        const courseGrades = grades
          .filter(grade =>
            (course.id && String(grade.courseId) === String(course.id)) ||
            (course.code && grade.courseCode?.toLowerCase() === course.code.toLowerCase()) ||
            (course.name && grade.courseName?.toLowerCase() === course.name.toLowerCase())
          )
          .sort((a, b) => (a.gradedAt || 0) - (b.gradedAt || 0));
        const normalized = courseGrades.map(scoreOf);
        const average = normalized.length ? normalized.reduce((sum, score) => sum + score, 0) / normalized.length : null;
        return { course, grades: courseGrades, average };
      }),
    [courses, grades]
  );

  const liveCourses = useMemo<CourseAnalyticsItem[]>(() => liveData?.courses ?? [], [liveData]);

  // Course filter options & average bars (merging local grades with live LMS fallback)
  const courseFilterOptions = useMemo<CourseAverageBar[]>(() => {
    const liveIndex = new Map<string, CourseAnalyticsItem>();
    for (const item of liveCourses) {
      if (item.courseId) liveIndex.set(`id:${item.courseId}`, item);
      if (item.courseCode) liveIndex.set(`code:${item.courseCode.toLowerCase().trim()}`, item);
      if (item.courseName) liveIndex.set(`name:${item.courseName.toLowerCase().trim()}`, item);
    }

    return performances.map(perf => {
      const live =
        (perf.course.id ? liveIndex.get(`id:${perf.course.id}`) : undefined) ||
        (perf.course.code ? liveIndex.get(`code:${perf.course.code.toLowerCase().trim()}`) : undefined) ||
        (perf.course.name ? liveIndex.get(`name:${perf.course.name.toLowerCase().trim()}`) : undefined);
      const liveAvg10 = live?.grade_summary?.average_pct != null ? live.grade_summary.average_pct / 10 : null;
      return {
        key: getCourseKey(perf.course),
        code: perf.course.code || perf.course.name.slice(0, 8).toUpperCase(),
        name: perf.course.name,
        color: perf.course.color,
        average: perf.average ?? liveAvg10,
        count: perf.grades.length,
      };
    });
  }, [performances, liveCourses]);

  const scoredCourses = performances.filter(item => item.average !== null);
  const overallAverage = scoredCourses.length
    ? scoredCourses.reduce((sum, item) => sum + (item.average || 0), 0) / scoredCourses.length
    : null;
  const targetGap = overallAverage === null ? 0 : overallAverage - target;
  const averageStatus =
    overallAverage === null ? null : overallAverage >= target ? 'pass' : overallAverage >= target - 2 ? 'close' : 'fail';

  const courseMetaMap = useMemo(() => {
    const map = new Map<string, { color: string; name: string; code: string }>();
    for (const c of courses) {
      map.set(getCourseKey(c), {
        color: c.color,
        name: c.name,
        code: c.code || c.name.slice(0, 8).toUpperCase(),
      });
    }
    return map;
  }, [courses]);

  const resolveCourseDisplay = (grade: ExamResult) => {
    const key = matchGradeToCourseKey(grade, courses);
    const meta = courseMetaMap.get(key);
    return {
      color: meta?.color || '#e06c82',
      name: meta?.name || grade.courseName || 'Khóa học Moodle',
      code: meta?.code || grade.courseCode || (grade.courseName || 'MOODLE').slice(0, 8).toUpperCase(),
    };
  };

  // Next 6 grades after latestResult, filtered by selectedCourseKey
  const recentFollowingGrades = useMemo(() => {
    const sorted = [...grades].sort((a, b) => (b.gradedAt || 0) - (a.gradedAt || 0));
    const filtered =
      selectedCourseKey === 'all'
        ? sorted
        : sorted.filter(g => matchGradeToCourseKey(g, courses) === selectedCourseKey);

    const withoutLatest = latestResult
      ? filtered.filter(g => !isSameGrade(g, latestResult))
      : filtered;

    return {
      items: withoutLatest.slice(0, 6),
      totalFiltered: filtered.length,
    };
  }, [grades, courses, selectedCourseKey, latestResult]);

  const latestCourseInfo = latestResult ? resolveCourseDisplay(latestResult) : null;

  return (
    <section className="home-learning-dashboard" aria-labelledby="home-learning-dashboard-title">
      <div className="home-learning-dashboard-head">
        <div>
          <h2 id="home-learning-dashboard-title">Bảng điểm</h2>
          <p>
            Tổng hợp điểm kiểm tra, bài tập và chuyên cần
            {liveData?.syncedAt
              ? ` · Cập nhật ${new Date(liveData.syncedAt).toLocaleString('vi-VN', {
                  day: '2-digit',
                  month: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : ''}
          </p>
        </div>
        <div className="home-learning-dashboard-head-actions">
          <button type="button" className="home-learning-dashboard-history" onClick={onOpenGradeHistory}>
            <BarChart3 size={14} /> Tất cả điểm ({grades.length})
          </button>
        </div>
      </div>

      {/* 1. Simplified Top Row: Average Score + Latest Result */}
      <div className="home-learning-top-row">
        <div className="home-learning-score-card primary">
          <div className="home-learning-avg-head">
            <span>Điểm trung bình</span>
            <div className="home-learning-target-inline" role="group" aria-label="Mục tiêu điểm trung bình">
              <button
                type="button"
                className={target <= 6.0 ? 'active pass' : ''}
                onClick={() => saveTarget(5.0)}
                title="Mục tiêu qua môn (> 5.0)"
              >
                &gt; 5.0
              </button>
              <button
                type="button"
                className={target > 6.0 ? 'active excel' : ''}
                onClick={() => saveTarget(8.0)}
                title="Mục tiêu xuất sắc (> 8.0)"
              >
                &gt; 8.0
              </button>
            </div>
          </div>
          <strong className={averageStatus ? `home-learning-avg-${averageStatus}` : ''}>
            {formatScore(overallAverage)}
            <small>/10</small>
          </strong>
          <div className={`home-learning-progress ${averageStatus || ''}`}>
            <i style={{ width: `${Math.min(100, Math.max(0, (overallAverage || 0) * 10))}%` }} />
          </div>
          <em>
            {overallAverage === null
              ? 'Chưa có dữ liệu điểm'
              : targetGap >= 0
                ? `Đạt mục tiêu (+${targetGap.toFixed(1)})`
                : `Thiếu ${Math.abs(targetGap).toFixed(1)} điểm so với mục tiêu ${target.toFixed(1)}`}
          </em>
        </div>

        {latestResult ? (
          <div className="home-learning-latest-card">
            <div className="home-learning-latest-left">
              <div className="home-learning-latest-badge-row">
                <span className="home-learning-latest-tag">
                  <Sparkles size={12} /> Kết quả mới nhất
                </span>
                <span className="home-learning-mod-tag">{moduleLabel(latestResult.itemModule)}</span>
                <span className={`result-status-tag ${latestResult.passed ? 'pass' : 'fail'}`}>
                  {latestResult.passed ? '✓ Đạt' : '✕ Cần cải thiện'}
                </span>
              </div>
              <h3 className="home-learning-latest-name" title={latestResult.name}>
                {latestResult.name}
              </h3>
              <div className="home-learning-latest-course">
                <span
                  className="home-learning-course-dot"
                  style={{ background: latestCourseInfo?.color || '#e06c82' }}
                />
                <span>{latestCourseInfo?.name || latestResult.courseName}</span>
              </div>
              {latestResult.feedback && latestResult.feedback !== '-' && (
                <div className="home-learning-latest-feedback">
                  <MessageSquare size={13} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>&ldquo;{latestResult.feedback}&rdquo;</span>
                </div>
              )}
            </div>

            <div className="home-learning-latest-right">
              <div className="home-learning-latest-score-group">
                <div className="home-learning-score-num-wrap">
                  <span className={`home-learning-score-val ${latestResult.passed ? 'pass' : 'fail'}`}>
                    {formatGrade(latestResult.score)}
                  </span>
                  <span className="home-learning-score-denom">/{formatGrade(latestResult.maxScore)}</span>
                </div>
                <div className="home-learning-mini-track">
                  <div
                    className={`result-progress-bar ${latestResult.passed ? 'pass' : 'fail'}`}
                    style={{
                      width: `${Math.min(100, Math.max(0, (latestResult.score / (latestResult.maxScore || 10)) * 100))}%`,
                    }}
                  />
                </div>
              </div>

              {Boolean(latestResult.gradedAt) && (
                <div className="home-learning-latest-date-tag">
                  <CalendarDays size={12} />
                  <span>
                    {new Date(latestResult.gradedAt!).toLocaleDateString('vi-VN', {
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric',
                    })}
                  </span>
                </div>
              )}

              {onOpenQuizAnalysis && (() => {
                const isAnalyzed = !!latestResult?.attemptId && analyzedAttemptIds?.has(Number(latestResult.attemptId));
                const route = resolveGradeRoute(latestResult, !!isAnalyzed);
                return (
                  <button
                    type="button"
                    className="result-ai-btn home-learning-latest-ai-btn"
                    onClick={() => onOpenQuizAnalysis(latestResult)}
                    title={route.buttonTooltip}
                    style={{
                      background: route.buttonGradient,
                      borderColor: route.borderColor,
                    }}
                  >
                    <Sparkles size={14} />
                    <span>{route.buttonLabel}</span>
                  </button>
                );
              })()}
            </div>
          </div>
        ) : (
          <div className="home-learning-latest-card empty">
            <p className="home-learning-empty" style={{ margin: 0 }}>
              Chưa có đầu điểm nào được đồng bộ từ Moodle.
            </p>
          </div>
        )}
      </div>

      {/* 2. Next 6 grades after latest + course filter (full course names) + modal button */}
      <div className="home-learning-recent-section">
        <div className="home-learning-recent-head">
          <div className="home-learning-panel-title">
            <History size={16} /> 6 đầu điểm tiếp theo
            <span className="home-learning-panel-meta">
              {recentFollowingGrades.items.length}/{recentFollowingGrades.totalFiltered} đầu điểm
            </span>
          </div>

          <div className="home-learning-recent-actions">
            <div className="home-learning-chart-filters" role="tablist" aria-label="Lọc điểm và biểu đồ theo khóa học">
              <button
                type="button"
                role="tab"
                aria-selected={selectedCourseKey === 'all'}
                className={`home-learning-chart-filter ${selectedCourseKey === 'all' ? 'active' : ''}`}
                onClick={() => setSelectedCourseKey('all')}
              >
                Tất cả ({grades.length})
              </button>
              {courseFilterOptions.map(opt => (
                <button
                  key={opt.key}
                  type="button"
                  role="tab"
                  aria-selected={selectedCourseKey === opt.key}
                  className={`home-learning-chart-filter ${selectedCourseKey === opt.key ? 'active' : ''}`}
                  onClick={() => setSelectedCourseKey(opt.key)}
                  title={opt.name}
                >
                  <span className="home-learning-chart-dot" style={{ background: opt.color }} />
                  <span>{opt.code}</span>
                  <small>{opt.count}</small>
                </button>
              ))}
            </div>

            <button
              type="button"
              className="home-learning-view-all-btn"
              onClick={onOpenGradeHistory}
            >
              Xem tất cả điểm
            </button>
          </div>
        </div>

        {recentFollowingGrades.items.length === 0 ? (
          <p className="home-learning-empty">
            {selectedCourseKey === 'all'
              ? 'Chưa có thêm đầu điểm nào sau kết quả mới nhất.'
              : 'Không có thêm đầu điểm nào cho khóa học này.'}
          </p>
        ) : (
          <div className="home-learning-recent-list">
            {recentFollowingGrades.items.map((item, idx) => {
              const info = resolveCourseDisplay(item);
              const s10 = scoreOf(item);
              const isAnalyzed = !!item.attemptId && analyzedAttemptIds?.has(Number(item.attemptId));
              const route = onOpenQuizAnalysis ? resolveGradeRoute(item, !!isAnalyzed) : null;

              return (
                <div className="home-learning-recent-row" key={`${item.id}-${item.attemptId ?? idx}`}>
                  <div className="home-learning-recent-main">
                    <span className="home-learning-course-dot" style={{ background: info.color }} />
                    <span className="result-course-code">{info.code.toUpperCase()}</span>
                    <div className="home-learning-recent-title-wrap">
                      <strong title={item.name}>{item.name}</strong>
                      <small>{moduleLabel(item.itemModule)}</small>
                    </div>
                  </div>

                  <div className="home-learning-recent-meta">
                    {Boolean(item.gradedAt) && (
                      <span className="home-learning-recent-date">
                        <CalendarDays size={12} />
                        {new Date(item.gradedAt!).toLocaleDateString('vi-VN', {
                          day: '2-digit',
                          month: '2-digit',
                          year: 'numeric',
                        })}
                      </span>
                    )}
                    <span className={`home-learning-recent-score ${item.passed ? 'pass' : 'fail'}`}>
                      {s10.toFixed(1)}/10
                      <small>({formatGrade(item.score)}/{formatGrade(item.maxScore)})</small>
                    </span>
                    {onOpenQuizAnalysis && route && (() => {
                      const stateClass = isAnalyzed
                        ? 'analyzed'
                        : route.hasDetails
                          ? 'diagnosable'
                          : 'chat-only';
                      return (
                        <button
                          type="button"
                          className={`home-learning-recent-ai-btn ${stateClass}`}
                          onClick={() => onOpenQuizAnalysis(item)}
                          title={`${route.buttonLabel} — ${route.buttonTooltip}`}
                          aria-label={route.buttonLabel}
                        >
                          {isAnalyzed ? (
                            <FileCheck2 size={13} />
                          ) : route.hasDetails ? (
                            <Sparkles size={13} />
                          ) : (
                            <MessageSquare size={13} />
                          )}
                        </button>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Chart (Column for all courses, Line for specific course) sharing the same filter */}
      <CourseGradesLineChart
        courses={courses}
        grades={grades}
        courseAverages={courseFilterOptions}
        target={target}
        selectedCourseKey={selectedCourseKey}
        onSelectCourseKey={setSelectedCourseKey}
        hideFilters
      />
    </section>
  );
}
