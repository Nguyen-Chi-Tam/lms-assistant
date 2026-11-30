'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CalendarDays,
  History,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  Target,
  TrendingUp,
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
  first: number | null;
  latest: number | null;
  trend: number | null;
};

const scoreOf = (grade: ExamResult) => (grade.maxScore ? (grade.score / grade.maxScore) * 10 : 0);

const TARGET_STORAGE_KEY = 'homepage-average-target';

function formatScore(value: number | null) {
  return value === null ? '—' : value.toFixed(1);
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

  const loadLiveGrades = useCallback(async () => {
    try {
      const token = window.localStorage.getItem('moodleToken');
      const response = await fetch('/api/dashboard/grades?force=true', {
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const payload = (await response.json()) as DashboardGradesResponse;
      if (response.ok || payload.mode === 'demo') {
        setLiveData(payload);
      }
    } catch {
      // keep local grades if live sync fails
    }
  }, []);

  useEffect(() => {
    void loadLiveGrades();
  }, [loadLiveGrades, userId]);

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
        const first = normalized[0] ?? null;
        const latest = normalized.at(-1) ?? null;
        return {
          course,
          grades: courseGrades,
          average,
          first,
          latest,
          trend: first !== null && latest !== null ? latest - first : null,
        };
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
  const strongest = scoredCourses.reduce<CoursePerformance | null>(
    (best, item) => (!best || (item.average || 0) > (best.average || 0) ? item : best),
    null
  );
  const improving = scoredCourses.filter(item => (item.trend || 0) > 0.2).length;
  const declining = scoredCourses.filter(item => (item.trend || 0) < -0.2).length;
  const targetGap = overallAverage === null ? 0 : overallAverage - target;
  const averageStatus =
    overallAverage === null ? null : overallAverage >= target ? 'pass' : overallAverage >= target - 2 ? 'close' : 'fail';

  // Section 3: Next 6 grades that came after latestResult, filtered by selectedCourseKey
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

  const courseColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of courses) {
      map.set(getCourseKey(c), c.color);
    }
    return map;
  }, [courses]);

  return (
    <section className="home-learning-dashboard" aria-labelledby="home-learning-dashboard-title">
      <div className="home-learning-dashboard-head">
        <div>
          <h2 id="home-learning-dashboard-title">Bảng điểm</h2>
          <p>
            Tổng hợp kết quả học tập theo khóa học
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

      {/* 1. Average score */}
      <div className="home-learning-dashboard-summary">
        <div className="home-learning-score-card primary">
          <span>Điểm trung bình</span>
          <strong className={averageStatus ? `home-learning-avg-${averageStatus}` : ''}>
            {formatScore(overallAverage)}
            <small>/10</small>
          </strong>
          <div className={`home-learning-progress ${averageStatus || ''}`}>
            <i style={{ width: `${Math.min(100, Math.max(0, (overallAverage || 0) * 10))}%` }} />
          </div>
          <em>{targetGap >= 0 ? `Đạt mục tiêu (+${targetGap.toFixed(1)})` : `Thiếu ${Math.abs(targetGap).toFixed(1)} điểm`}</em>
        </div>
        <div className="home-learning-score-card">
          <span>Môn cao nhất</span>
          <strong className="home-learning-course-value">
            {strongest ? strongest.course.code || strongest.course.name : '—'}
          </strong>
          <em>{strongest ? `${formatScore(strongest.average)}/10` : 'Chưa có dữ liệu'}</em>
        </div>
        <div className="home-learning-score-card">
          <span>Xu hướng</span>
          <strong className="home-learning-trend-value">
            <TrendingUp size={18} /> {improving} cải thiện
          </strong>
          <em>{declining} môn cần chú ý</em>
        </div>
      </div>

      <div className="home-learning-target">
        <div>
          <div className="home-learning-panel-title">
            <Target size={16} /> Mục tiêu điểm trung bình
            <span style={{ marginLeft: '6px', color: target <= 6.0 ? '#34d399' : '#e06c82', fontWeight: 600 }}>
              ({target <= 6.0 ? '> 5.0' : '> 8.0'})
            </span>
          </div>
          <p>{target <= 6.0 ? 'Mức qua môn (> 5.0)' : 'Mức giỏi / xuất sắc (> 8.0)'}</p>
        </div>
        <div className="home-learning-target-presets">
          <button
            type="button"
            className={`home-learning-target-btn ${target <= 6.0 ? 'active pass-mode' : ''}`}
            onClick={() => saveTarget(5.0)}
            title="Mục tiêu qua môn (> 5.0)"
          >
            <ShieldCheck size={14} />
            <span>Qua môn (&gt; 5.0)</span>
          </button>
          <button
            type="button"
            className={`home-learning-target-btn ${target > 6.0 ? 'active excel-mode' : ''}`}
            onClick={() => saveTarget(8.0)}
            title="Mục tiêu xuất sắc (> 8.0)"
          >
            <Sparkles size={14} />
            <span>Xuất sắc (&gt; 8.0)</span>
          </button>
        </div>
      </div>

      {/* 2. Latest grades */}
      {latestResult && (
        <div className="home-learning-latest-card">
          <div className="home-learning-latest-left">
            <div className="home-learning-latest-badge-row">
              <span className="home-learning-latest-tag">
                <Sparkles size={12} /> Kết quả bài thi mới nhất
              </span>
              <span className={`result-status-tag ${latestResult.passed ? 'pass' : 'fail'}`}>
                {latestResult.passed ? '✓ Đạt' : '✕ Cần cải thiện'}
              </span>
              <span className="result-course-code">{(latestResult.courseCode || 'MOODLE').toUpperCase()}</span>
              <span className="result-course-title" title={latestResult.courseName}>
                {latestResult.courseName}
              </span>
            </div>
            <h3 className="home-learning-latest-name" title={latestResult.name}>
              {latestResult.name}
            </h3>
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

            {latestResult.gradedAt && (
              <div className="home-learning-latest-date-tag">
                <CalendarDays size={12} />
                <span>
                  {new Date(latestResult.gradedAt).toLocaleDateString('vi-VN', {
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
      )}

      {/* 3. Next 6 grades after latest + course filter + modal button */}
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
          </div>
        </div>

        {recentFollowingGrades.items.length === 0 ? (
          <p className="home-learning-empty">
            {selectedCourseKey === 'all'
              ? 'Chưa có thêm đầu điểm nào sau bài thi mới nhất.'
              : 'Không có thêm đầu điểm nào cho khóa học này.'}
          </p>
        ) : (
          <div className="home-learning-recent-list">
            {recentFollowingGrades.items.map((item, idx) => {
              const key = matchGradeToCourseKey(item, courses);
              const color = courseColorMap.get(key) || '#e06c82';
              const s10 = scoreOf(item);
              const isAnalyzed = !!item.attemptId && analyzedAttemptIds?.has(Number(item.attemptId));
              const route = onOpenQuizAnalysis ? resolveGradeRoute(item, !!isAnalyzed) : null;

              return (
                <div className="home-learning-recent-row" key={`${item.id}-${item.attemptId ?? idx}`}>
                  <div className="home-learning-recent-main">
                    <span className="home-learning-course-dot" style={{ background: color }} />
                    <span className="result-course-code">{(item.courseCode || 'MOODLE').toUpperCase()}</span>
                    <div className="home-learning-recent-title-wrap">
                      <strong title={item.name}>{item.name}</strong>
                      <small>{item.courseName}</small>
                    </div>
                  </div>

                  <div className="home-learning-recent-meta">
                    {item.gradedAt && (
                      <span className="home-learning-recent-date">
                        <CalendarDays size={12} />
                        {new Date(item.gradedAt).toLocaleDateString('vi-VN', {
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
                    {onOpenQuizAnalysis && route && (
                      <button
                        type="button"
                        className="home-learning-recent-ai-btn"
                        onClick={() => onOpenQuizAnalysis(item)}
                        title={route.buttonTooltip}
                      >
                        <Sparkles size={12} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. Chart (Column for all courses, Line for specific course) sharing the same filter */}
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
