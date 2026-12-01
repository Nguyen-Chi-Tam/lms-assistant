import { NextResponse, after } from 'next/server';
import { generateText, generateTextStream, detectTaskCategory } from '@/models/registry';
import { supabaseAdmin } from '@/lib/database/supabase';
import { parseDocumentFromUrl } from '@/lib/rag/document-parser';
import {
  generateEmbeddings,
  formatChunksForPrompt,
  extractChapterNumber,
  scoreAndSelectChunks,
  indexDocuments,
  filterSourcesByPromptMetadata,
  reformulateQueryWithGroq,
  type RawDocument,
  type DocumentChunk,
} from '@/lib/rag/rag';
import {
  getStoredCourseEmbeddings,
  getExistingCourseFileIds,
  vectorizeAndStoreLmsSource,
  getDocumentTOC,
  hydrateChunksWithParentText,
  isWebOrTransientSource,
} from '@/lib/rag/pinecone-vector';
import { rerankChunksWithCohere } from '@/models/cohere';
import { getLearningArtifacts } from '@/lib/learning/learning-artifacts';
import { getStudentCourseProgressContext } from '@/lib/learning/student-progress';
import { getPersonalMaterials } from '@/lib/database/firebase-data';
import { getLatestUserApiKey } from '@/lib/security/key-manager';
import type { ExamResult, RagMode, CitationSource } from '@/app/types';
import {
  findCachedAnswer,
  storeCachedAnswer,
  purgeExpiredSemanticCache,
  isPersonalQuery,
} from '@/lib/rag/semantic-cache';
import { stripFluff, stripCitationMarkers, COMMON_FLUFF_STOP_SEQUENCES } from '@/lib/ai/anti-fluff';
import { getCircuitBreakerNotice } from '@/lib/ai/language-detector';
import {
  checkQueryScope,
  filterValidHistory,
  isStudentProgressQuery,
  REFUSAL_MESSAGE,
} from '@/lib/ai/scope-guard';

// In-memory RAM cache for parsed transient documents / Web links (0ms on subsequent turns)
const PARSED_DOC_CACHE_MAX = 80;
const PARSED_DOC_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const parsedDocRamCache = new Map<string, { text: string; expiresAt: number }>();

async function parseDocumentCached(
  url: string,
  name: string,
  userKeys: string[]
): Promise<string> {
  const cacheKey = `${url}::${name.toLowerCase()}`;
  const cached = parsedDocRamCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.text;
  }
  const text = await parseDocumentFromUrl(url, name, { userKeys });
  if (text && text.trim().length > 20) {
    if (parsedDocRamCache.size >= PARSED_DOC_CACHE_MAX) {
      const firstKey = parsedDocRamCache.keys().next().value;
      if (firstKey) parsedDocRamCache.delete(firstKey);
    }
    parsedDocRamCache.set(cacheKey, { text, expiresAt: Date.now() + PARSED_DOC_CACHE_TTL_MS });
  }
  return text || '';
}

// Throttle background semantic cache LRU eviction to at most once every 30 minutes per instance
let lastCachePurgeAt = 0;
const CACHE_PURGE_INTERVAL_MS = 30 * 60 * 1000;

function scheduleBackgroundCacheWrite(params: {
  question: string;
  canonicalQuery: string;
  answer: string;
  courseId: string;
  embedding?: number[];
}): void {
  const runMaintenance = async () => {
    await storeCachedAnswer(params).catch(() => {});
    const now = Date.now();
    if (now - lastCachePurgeAt > CACHE_PURGE_INTERVAL_MS) {
      lastCachePurgeAt = now;
      await purgeExpiredSemanticCache(30).catch(() => {});
    }
  };
  try {
    after(runMaintenance);
  } catch {
    void runMaintenance();
  }
}

interface ChatHistoryItem {
  role: 'user' | 'ai' | 'model' | 'assistant';
  text: string;
}

interface SourceItem {
  id?: string;
  name: string;
  url?: string;
  type?: string;
  courseId?: string | number;
  moduleId?: number;
  fileId?: number;
  sectionId?: string | number;
  sectionName?: string;
  chapter?: string | number;
  isStudentUpload?: boolean;
}

interface UpcomingDeadlineItem {
  name: string;
  timestamp: number;
  type?: string;
  url?: string;
}

export async function POST(request: Request) {
  try {
    const {
      question = '',
      sourceNames = [],
      sources = [],
      course = '',
      courseCode = '',
      courseId,
      userId,
      userName,
      sessionId,
      gradebook = [],
      upcomingDeadlines = [],
      allowExternalSource = false,
      ragMode: rawRagMode,
      answerStyle = 'concise',
      history = [],
      model = 'auto',
      strictModel = false,
      stream = false,
      sectionId,
      sectionName,
      chapter,
      stop,
      stopSequences,
    } = (await request.json()) as {
      question?: string;
      sourceNames?: string[];
      sources?: SourceItem[];
      course?: string;
      courseCode?: string;
      courseId?: string | number;
      userId?: number;
      userName?: string;
      sessionId?: string;
      gradebook?: ExamResult[];
      upcomingDeadlines?: UpcomingDeadlineItem[];
      allowExternalSource?: boolean;
      ragMode?: RagMode;
      answerStyle?: 'concise' | 'detailed';
      history?: ChatHistoryItem[];
      model?: string;
      /** When true the manually selected model must answer alone, no cascade fallback. */
      strictModel?: boolean;
      stream?: boolean;
      sectionId?: string | number;
      sectionName?: string;
      chapter?: string | number;
      stop?: string[];
      stopSequences?: string[];
    };

    const ragMode: RagMode =
      rawRagMode === 'strict' || rawRagMode === 'hybrid' || rawRagMode === 'creative'
        ? rawRagMode
        : allowExternalSource
          ? 'creative'
          : 'hybrid';
    const isExternalMode = ragMode === 'creative';

    if (!question.trim()) {
      return NextResponse.json({ error: 'Câu hỏi không được để trống.' }, { status: 400 });
    }

    const effectiveSources: SourceItem[] =
      sources.length > 0
        ? sources
        : sourceNames.map(name => ({ name }));

    const effectiveSourceNames = effectiveSources.map(s => s.name);

    // 1-Key BYOK Frontline Policy: load only the single latest BYOK key (if Gemini, reuse for OCR/embeddings).
    const latestByokKey = typeof userId === 'number' ? await getLatestUserApiKey(userId).catch(() => null) : null;
    const userGeminiKeys = latestByokKey?.provider === 'gemini' ? [latestByokKey.apiKey] : [];
    if (latestByokKey) {
      const masked = `${latestByokKey.apiKey.slice(0, 6)}...${latestByokKey.apiKey.slice(-4)}`;
      console.log(`[AI Orchestrator] 1-Key BYOK active for user ${userId}: ${latestByokKey.provider} (${masked})`);
    }

    // ── Layer 4: History Hygiene (Filter out refused/blocked turns) ──
    const sanitizedHistory = filterValidHistory(history);
    const hasHistory = sanitizedHistory.length > 0;

    // ── Pha A: Conditional Query Reformulation (#15) ──
    // Chỉ gọi Groq viết lại câu hỏi khi prompt quá ngắn (< 5 từ), chứa đại từ mơ hồ ("nó", "cái này", "phần trên"...)
    // hoặc hỏi về Tiến độ học tập cá nhân (Tầng 0). Câu hỏi đầy đủ chủ ngữ đi thẳng sang tạo embedding (tiết kiệm ~900ms).
    const trimmedQuestion = question.trim();
    const wordCount = trimmedQuestion.split(/\s+/).length;
    const hasAmbiguousPronoun =
      /\b(nó|cái này|phần trên|phần này|những cái này|chúng|chúng nó|hai cái đó|cái đó|điều đó|ở trên|như trên|they|them|it|these|those)\b/i.test(
        trimmedQuestion
      );
    const isLikelyProgressQuery = isStudentProgressQuery(trimmedQuestion);
    const needsReformulation = wordCount < 5 || (hasHistory && hasAmbiguousPronoun) || hasAmbiguousPronoun || isLikelyProgressQuery;

    let searchQuery: string = trimmedQuestion;
    /** Intent Tầng 0/3 được Groq trả về trong CÙNG request với cụm từ khóa (0ms thêm). */
    let reformulatedIntent: 'student_progress' | 'curriculum_or_prereq' | 'off_topic' | undefined;
    if (needsReformulation) {
      const queryReformulation = await reformulateQueryWithGroq(trimmedQuestion, {
        courseContext: course ? `${course} (${courseCode})` : undefined,
        history: hasHistory ? sanitizedHistory.slice(-4) : undefined,
      });
      searchQuery = queryReformulation.reformulatedQuery || trimmedQuestion;
      reformulatedIntent = queryReformulation.intent;
    }
    const isStream = Boolean(stream || request.headers.get('accept')?.includes('text/event-stream'));
    const moodleCourseId = Number(courseId) || undefined;

    // ── Layer 1: Scope Gatekeeper (0ms fast-path khi câu hỏi rõ nghĩa đã bỏ qua Reformulation) ──
    // OUT_OF_SCOPE_REGEX luôn chạy đầu tiên bên trong checkQueryScope nên prompt injection vẫn bị chặn ở 0ms.
    const scopeCheck = await checkQueryScope({
      standaloneQuery: trimmedQuestion,
      courseName: course ? `${course} (${courseCode})` : 'Môn học hiện tại',
      courseSummary: courseCode ? `Môn học mã ${courseCode}` : undefined,
      uploadedFileNames: effectiveSources.map(s => s.name),
      userId,
      preclassifiedIntent:
        reformulatedIntent === 'student_progress'
          ? 'STUDENT_PROGRESS'
          : reformulatedIntent === 'off_topic'
            ? 'OUT_OF_SCOPE'
            : undefined,
    });

    const isStudentProgress = scopeCheck.intent === 'STUDENT_PROGRESS';

    // Tầng 0 nhưng chỉ trả đúng khía cạnh sinh viên hỏi (không lan sang phần khác).
    const progressFocus = {
      exam: /kiểm tra|bài thi|trắc nghiệm|quiz|điểm|lỗi sai|hổng|yếu|chỗ sai|cải thiện|phân tích|tiến bộ|so với|lần trước|bài trước|tăng|giảm|xu hướng|so sánh/i.test(question),
      attendance: /điểm danh|vắng|chuyên cần|đi học|buổi học/i.test(question),
      homework: /bài tập|nộp|hạn nộp|deadline|quá hạn|sắp hạn|sắp tới/i.test(question),
    };
    if (!progressFocus.exam && !progressFocus.attendance && !progressFocus.homework) {
      progressFocus.exam = true;
      progressFocus.attendance = true;
      progressFocus.homework = true;
    }

    if (scopeCheck.intent === 'OUT_OF_SCOPE') {
      console.log(`[Scope Gatekeeper] Blocked OUT_OF_SCOPE query: "${question}" (${scopeCheck.reason})`);
      if (isStream) {
        const encoder = new TextEncoder();
        const readableStream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ delta: REFUSAL_MESSAGE })}\n\n`)
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  done: true,
                  fullText: REFUSAL_MESSAGE,
                  sources: [],
                  model: 'Scope Gatekeeper (Lớp 1)',
                  provider: 'guardrail',
                  blocked: true,
                  ragMode,
                  isFallback: false,
                })}\n\n`
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });

        return new Response(readableStream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      return NextResponse.json({
        answer: REFUSAL_MESSAGE,
        reply: REFUSAL_MESSAGE,
        sources: [],
        model: 'Scope Gatekeeper (Lớp 1)',
        provider: 'guardrail',
        blocked: true,
        ragMode,
        isFallback: false,
      });
    }

    // ── TẦNG 0 (student_progress): chấp thuận ngay, nạp số liệu thực tế ──
    // Không phụ thuộc vào Cohere Rerank hay độ tương đồng PDF.
    let studentProgressContext = '';
    if (isStudentProgress) {
      try {
        studentProgressContext = await getStudentCourseProgressContext({
          userId: typeof userId === 'number' ? userId : 4,
          courseId: moodleCourseId,
          courseName: course || undefined,
          gradebook,
          focus: progressFocus,
        });
        console.log(
          `[Scope Gatekeeper] Tier 0 student_progress accepted (user ${userId}, course ${moodleCourseId ?? 'n/a'})`
        );
      } catch (progressErr) {
        console.warn('[Scope Gatekeeper] Could not load student progress context:', progressErr);
        studentProgressContext =
          '=== DỮ LIỆU TIẾN ĐỘ HỌC TẬP THỰC TẾ ===\n- Hệ thống chưa truy xuất được số liệu lúc này. Chỉ được nói rõ điều này, TUYỆT ĐỐI không bịa điểm số, ngày hạn hay số buổi điểm danh.';
      }
    }

    // ── Semantic Cache Interception (0ms / 0 tokens) ──
    // Check if question is personal (contains personal keywords, gradebook queries, or student uploads).
    // If it's a standalone general question and matches a cached answer in this course (similarity >= 0.92),
    // return immediately to avoid burning LLM quota, database vector scans, and Cohere rerank latency.
    const isStudentUpload = effectiveSources.some(s => s.isStudentUpload);
    const hasGradebook = Array.isArray(gradebook) && gradebook.length > 0;
    const isFollowUp = hasHistory && searchQuery.toLowerCase() !== question.toLowerCase();
    const isMultiTurn = sanitizedHistory.length > 1;
    const isPersonal = isStudentUpload || hasGradebook || isPersonalQuery(question) || isFollowUp || isStudentProgress;
    const baseCourseId =
      courseId !== undefined && courseId !== null && String(courseId).trim() !== ''
        ? String(courseId)
        : 'global';
    // A semantic answer is only reusable when it was generated from the same
    // source selection and retrieval mode.  Course-only cache keys can leak an
    // answer grounded in one chapter into another chapter of the same course.
    const sourceFingerprint = effectiveSources
      .map(s => String(s.fileId || s.moduleId || s.id || s.url || s.name).toLowerCase())
      .sort()
      .join('|') || 'all';
    const retrievalFingerprint = [
      ragMode,
      `section:${sectionId ?? sectionName ?? ''}`,
      `chapter:${chapter ?? extractChapterNumber(searchQuery) ?? extractChapterNumber(question) ?? ''}`,
      `sources:${sourceFingerprint}`,
    ].join('::');
    const effectiveCourseId = `${baseCourseId}::${retrievalFingerprint}`;

    // ── Pha A: Parallel Pre-LLM Phase (Semantic Cache + Vector RAG + Context Harvesting) ──
    const canCheckSemanticCache = !strictModel && !isPersonal && !isMultiTurn && ragMode !== 'creative';

    // Prompt-Aware Metadata Filtering ("Judge the book by its cover") runs locally (<1ms) BEFORE any I/O
    const preFilteredSources = filterSourcesByPromptMetadata(effectiveSources, question);
    const studentSources = preFilteredSources.filter(isWebOrTransientSource);
    const lmsSources = preFilteredSources.filter(s => !isWebOrTransientSource(s));
    const isSubset = preFilteredSources.length < effectiveSources.length;

    // Prepare gradebook & client-supplied deadlines locally (<1ms)
    let documentContext = '';
    let artifactContext = '';
    let gradebookContext = '';
    const relevantDocTitles: string[] = [];
    const docMap = new Map<string, string>();

    if (Array.isArray(gradebook) && gradebook.length > 0) {
      gradebookContext = gradebook
        .map((result, index) => {
          const score = `${result.score}/${result.maxScore}`;
          return `--- ĐIỂM LMS [${index + 1}] ---\nBài: ${result.name}\nĐiểm: ${score}${result.percentage ? ` (${result.percentage})` : ''}\nNhận xét: ${result.feedback || 'Chưa có nhận xét'}\nTrạng thái: ${result.passed === false ? 'Chưa đạt' : result.passed === true ? 'Đạt' : 'Chưa xác định'}`;
        })
        .join('\n\n');
    }

    let deadlineContext = '';
    const nowTimestamp = Date.now();
    let courseDeadlines: Array<{ name: string; due: string; type?: string }> = [];

    if (Array.isArray(upcomingDeadlines) && upcomingDeadlines.length > 0) {
      courseDeadlines = upcomingDeadlines
        .filter(d => d.timestamp > nowTimestamp)
        .slice(0, 6)
        .map(d => ({
          name: d.name,
          due: new Date(d.timestamp).toLocaleString('vi-VN', {
            hour: '2-digit',
            minute: '2-digit',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
          }),
          type: d.type,
        }));
    }

    // Generate 1 shared query embedding when Semantic Cache is enabled so Cache lookup & later persistence reuse it
    let sharedQueryEmbedding: number[] | undefined;
    const textToEmbed = searchQuery && searchQuery.length >= 3 ? searchQuery : trimmedQuestion;

    const [
      cacheResult,
      dbEventsResult,
      artifactsResult,
      matsResult,
      existingLmsFileIdsResult,
      storedRetrievedChunksResult,
    ] = await Promise.allSettled([
      canCheckSemanticCache
        ? (async () => {
            try {
              const [embed] = await generateEmbeddings([textToEmbed]);
              if (embed && embed.length > 0) sharedQueryEmbedding = embed;
            } catch {
              // Proceed with findCachedAnswer memory/fallback path
            }
            return findCachedAnswer({
              question,
              canonicalQuery: searchQuery,
              courseId: effectiveCourseId,
              threshold: 0.92,
              precomputedEmbedding: sharedQueryEmbedding,
            });
          })()
        : Promise.resolve(null),
      courseDeadlines.length === 0 && moodleCourseId && supabaseAdmin
        ? supabaseAdmin
            .from('events')
            .select('title, deliver_time, event_type')
            .eq('moodle_course_id', moodleCourseId)
            .gte('deliver_time', new Date().toISOString())
            .order('deliver_time', { ascending: true })
            .limit(6)
        : Promise.resolve({ data: null }),
      moodleCourseId
        ? getLearningArtifacts({ userId: Number(userId) || 4, moodleCourseId, limit: 10 })
        : Promise.resolve([]),
      !isStudentProgress && ragMode !== 'creative' && moodleCourseId && studentSources.length > 0
        ? getPersonalMaterials({ moodleCourseId, limit: 10 })
        : Promise.resolve([]),
      !isStudentProgress && ragMode !== 'creative' && moodleCourseId && lmsSources.length > 0
        ? getExistingCourseFileIds(moodleCourseId)
        : Promise.resolve(new Set<number>()),
      !isStudentProgress && ragMode !== 'creative' && moodleCourseId && lmsSources.length > 0
        ? getStoredCourseEmbeddings(moodleCourseId, {
            docTitles: isSubset ? lmsSources.map(s => s.name) : undefined,
          })
        : Promise.resolve([] as DocumentChunk[]),
    ]);

    // Fast Return on Semantic Cache Hit (0 LLM tokens)
    const cachedHit = cacheResult.status === 'fulfilled' ? cacheResult.value : null;
    if (cachedHit) {
      const citedSources = compileAllSources({
        aiText: cachedHit.answer,
        ragMode,
        relevantChunks: [],
        isParametricFallback: false,
        isStudentProgress,
        groundingMetadata: null,
        course,
        question,
      });

      if (isStream) {
        const encoder = new TextEncoder();
        const readableStream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ delta: cachedHit.answer })}\n\n`)
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  done: true,
                  sources: citedSources,
                  model: 'Bộ nhớ đệm (Semantic Cache - 0 token)',
                  modelId: 'cache:semantic',
                  provider: 'cache',
                  cached: true,
                  ragMode,
                  isFallback: false,
                })}\n\n`
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });

        return new Response(readableStream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      return NextResponse.json({
        answer: cachedHit.answer,
        sources: citedSources,
        model: 'Bộ nhớ đệm (Semantic Cache - 0 token)',
        provider: 'cache',
        cached: true,
        ragMode,
        isFallback: false,
      });
    }

    // Unpack parallel DB events
    if (courseDeadlines.length === 0 && dbEventsResult.status === 'fulfilled') {
      const dbEvts = (dbEventsResult.value as { data?: Array<{ title: string; deliver_time: string; event_type?: string }> | null })?.data;
      if (dbEvts && dbEvts.length > 0) {
        courseDeadlines = dbEvts.map(e => ({
          name: e.title,
          due: new Date(e.deliver_time).toLocaleString('vi-VN', {
            hour: '2-digit',
            minute: '2-digit',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
          }),
          type: e.event_type,
        }));
      }
    }

    if (courseDeadlines.length > 0) {
      deadlineContext = courseDeadlines
        .map(
          (d, idx) =>
            `- [${idx + 1}] ${d.name} (Hạn chót: ${d.due}${d.type ? ` | Phân loại: ${d.type}` : ''})`
        )
        .join('\n');
    }

    // Unpack parallel learning artifacts
    if (artifactsResult.status === 'fulfilled') {
      const artifacts = artifactsResult.value;
      if (artifacts && artifacts.length > 0) {
        artifactContext = artifacts
          .slice(0, 5)
          .map((artifact, index) => {
            const title = artifact.title || artifact.artifact_type || 'Học liệu';
            return `- [Học liệu ${index + 1}] ${artifact.artifact_type.toUpperCase()}: "${title}"`;
          })
          .join('\n');
      }
    } else {
      console.warn('Could not query learning artifacts in tutor:', artifactsResult.reason);
    }

    const skipRagAndRerank = isStudentProgress || ragMode === 'creative';

    // Only parse personal materials / LMS docs / student URLs when RAG is active (skipped in Layer 0 & Creative mode)
    const storedLmsChunks: DocumentChunk[] =
      !skipRagAndRerank && storedRetrievedChunksResult.status === 'fulfilled'
        ? storedRetrievedChunksResult.value
        : [];
    const existingLmsFileIds: Set<number> =
      !skipRagAndRerank && existingLmsFileIdsResult.status === 'fulfilled'
        ? existingLmsFileIdsResult.value
        : new Set<number>();

    let indexedStudentChunks: DocumentChunk[] = [];
    if (!skipRagAndRerank) {
      if (matsResult.status === 'fulfilled' && studentSources.length > 0) {
        const mats = matsResult.value;
        if (mats && mats.length > 0) {
          const selectedTransientNames = new Set(studentSources.map(s => s.name.toLowerCase()));
          const matchedMats = mats.filter(
            mat =>
              mat.storage_url &&
              mat.title &&
              selectedTransientNames.has(String(mat.title).toLowerCase()) &&
              !docMap.has(String(mat.title).toLowerCase())
          );
          if (matchedMats.length > 0) {
            await Promise.allSettled(
              matchedMats.map(async mat => {
                try {
                  const text = await parseDocumentCached(String(mat.storage_url), String(mat.title), userGeminiKeys);
                  if (text && text.length > 50) docMap.set(String(mat.title).toLowerCase(), text);
                } catch {
                  // ignore unavailable material
                }
              })
            );
          }
        }
      }

      if (moodleCourseId && lmsSources.length > 0) {
        const lmsToIngest = lmsSources.filter(src => {
          const fid = Number(src.fileId || src.moduleId);
          return fid && !existingLmsFileIds.has(fid);
        });

        if (lmsToIngest.length > 0) {
          await Promise.allSettled(
            lmsToIngest.map(async src => {
              if (!src.url) return;
              try {
                const extractedText = await parseDocumentCached(src.url, src.name, userGeminiKeys);
                if (extractedText && extractedText.trim().length > 20) {
                  const fid = Number(src.fileId || src.moduleId) || 1;
                  await vectorizeAndStoreLmsSource({
                    moodleCourseId,
                    moodleFileId: fid,
                    documentTitle: src.name,
                    text: extractedText,
                    metadata: {
                      sectionId: src.sectionId,
                      sectionName: src.sectionName,
                      chapter: src.chapter || extractChapterNumber(src.name) || undefined,
                      courseId: moodleCourseId,
                      courseCode,
                    },
                  });
                  docMap.set(src.name.toLowerCase(), extractedText);
                }
              } catch (parseErr) {
                console.warn(`Could not vectorize LMS document ${src.name}:`, parseErr);
              }
            })
          );
        }
      }

      // B. For Student personal uploads / transient sources: RAM-cached parse (0ms on repeat turns)
      const studentUrlsToFetch = studentSources.filter(
        src => src.url && !docMap.has(src.name.toLowerCase())
      );
      if (studentUrlsToFetch.length > 0) {
        await Promise.allSettled(
          studentUrlsToFetch.map(async src => {
            try {
              const extractedText = await parseDocumentCached(src.url!, src.name, userGeminiKeys);
              if (extractedText && extractedText.trim()) {
                docMap.set(src.name.toLowerCase(), extractedText);
              }
            } catch (parseErr) {
              console.warn(`Could not parse student document ${src.name}:`, parseErr);
            }
          })
        );
      }

      // Compile student documents
      const compiledStudentDocs: RawDocument[] = [];
      for (const src of studentSources) {
        const lowerName = src.name.toLowerCase();
        let text = docMap.get(lowerName) || '';
        if (!text) {
          for (const [key, val] of docMap.entries()) {
            if (key.includes(lowerName) || lowerName.includes(key)) {
              text = val;
              break;
            }
          }
        }
        if (text && text.trim() && !compiledStudentDocs.some(d => d.title === src.name)) {
          compiledStudentDocs.push({
            title: src.name,
            text,
            metadata: {
              sectionId: src.sectionId,
              sectionName: src.sectionName,
              chapter: src.chapter || extractChapterNumber(src.name) || undefined,
              courseId: moodleCourseId,
              courseCode,
            },
          });
          relevantDocTitles.push(src.name);
        }
      }

      // If any LMS source has no chunks in Supabase (or table empty / offline fallback), also compile missing LMS docs to memory
      const missingLmsSources = lmsSources.filter(src => {
        const lower = src.name.toLowerCase();
        const hasChunks = storedLmsChunks.some(c => c.docTitle.toLowerCase() === lower);
        return !hasChunks && !docMap.has(lower) && src.url;
      });
      if (missingLmsSources.length > 0) {
        await Promise.allSettled(
          missingLmsSources.map(async src => {
            try {
              const extractedText = await parseDocumentCached(src.url!, src.name, userGeminiKeys);
              if (extractedText && extractedText.trim()) {
                docMap.set(src.name.toLowerCase(), extractedText);
              }
            } catch {}
          })
        );
      }

      if (missingLmsSources.length > 0 || (storedLmsChunks.length === 0 && lmsSources.length > 0)) {
        for (const src of (missingLmsSources.length > 0 ? missingLmsSources : lmsSources)) {
          const lowerName = src.name.toLowerCase();
          let text = docMap.get(lowerName) || '';
          if (!text) {
            for (const [key, val] of docMap.entries()) {
              if (key.includes(lowerName) || lowerName.includes(key)) {
                text = val;
                break;
              }
            }
          }
          if (text && text.trim() && !compiledStudentDocs.some(d => d.title === src.name)) {
            compiledStudentDocs.push({
              title: src.name,
              text,
              metadata: {
                sectionId: src.sectionId,
                sectionName: src.sectionName,
                chapter: src.chapter || extractChapterNumber(src.name) || undefined,
                courseId: moodleCourseId,
                courseCode,
              },
            });
            relevantDocTitles.push(src.name);
          }
        }
      }

      // Index student documents into RAM chunks
      if (compiledStudentDocs.length > 0) {
        try {
          indexedStudentChunks = await indexDocuments(compiledStudentDocs);
        } catch (idxErr) {
          console.warn('Index student documents error:', idxErr);
        }
      }
    }

    // Combine candidate chunks: Persistent Pinecone chunks + in-memory student chunks
    const allCandidateChunks: DocumentChunk[] = [...storedLmsChunks, ...indexedStudentChunks];

    // Detect structural / meta queries about the selected documents (TOC, chapters, overview, summary)
    const lowerQ = question.toLowerCase();
    const isDocOverviewQuery =
      lowerQ.includes('mục lục') ||
      lowerQ.includes('tóm tắt') ||
      lowerQ.includes('tổng hợp') ||
      lowerQ.includes('tổng quan') ||
      lowerQ.includes('tài liệu trên') ||
      lowerQ.includes('tài liệu này') ||
      lowerQ.includes('bao nhiêu chương') ||
      lowerQ.includes('các chương') ||
      lowerQ.includes('nội dung của tài liệu') ||
      lowerQ.includes('gồm những gì') ||
      lowerQ.includes('table of contents') ||
      lowerQ.includes('overview') ||
      lowerQ.includes('outline');

    let ragDocuments: Array<{ id?: string; title?: string; text: string }> = [];
    let relevantChunks: DocumentChunk[] = [];
    let isParametricFallback = false;

    if (skipRagAndRerank) {
      // Layer 0 (student_progress) & Creative mode: skip RAG retrieval & Cohere rerank completely
      if (isStudentProgress) {
        console.log('[Layer 0] Skipped document parsing, RAG retrieval, and Cohere rerank for student_progress');
      }
      documentContext = '';
      ragDocuments = [];
      relevantChunks = [];
    } else if (allCandidateChunks.length > 0) {
      try {
        if (isDocOverviewQuery) {
          // ── Issue 2 Fix: TOC Metadata Bypass ──
          // Step 1: Check for pre-extracted TOC chunks (page_number = -1) already loaded in candidates
          const tocChunks = allCandidateChunks.filter(c => c.chunkIndex === -1);

          if (tocChunks.length > 0) {
            documentContext = tocChunks
              .map((chunk, idx) => `--- TÀI LIỆU [${idx + 1}]: "${chunk.docTitle}" (Mục lục & Cấu trúc đầy đủ) ---\n${chunk.text}`)
              .join('\n\n');
            ragDocuments = tocChunks.map((c, idx) => ({
              id: `doc_${idx + 1}`,
              title: c.docTitle,
              text: c.text,
            }));
            relevantChunks = tocChunks;
          } else {
            // Step 2: Try fetching TOC directly from Supabase (bypasses RAG vector search)
            const docTitles = Array.from(new Set(allCandidateChunks.map(c => c.docTitle)));
            let tocFetched = false;

            if (moodleCourseId) {
              try {
                const tocResults = await getDocumentTOC(moodleCourseId, { docTitles });
                if (tocResults.length > 0) {
                  documentContext = tocResults
                    .map((toc, idx) => `--- TÀI LIỆU [${idx + 1}]: "${toc.docTitle}" (Mục lục & Cấu trúc đầy đủ) ---\n${toc.tocText}`)
                    .join('\n\n');
                  ragDocuments = tocResults.map((toc, idx) => ({
                    id: `doc_${idx + 1}`,
                    title: toc.docTitle,
                    text: toc.tocText,
                  }));
                  relevantChunks = allCandidateChunks.slice(0, 5);
                  tocFetched = true;
                }
              } catch (tocErr) {
                console.warn('[TOC Bypass] Fetch failed, using fallback:', tocErr);
              }
            }

            // Step 3: Fallback — use lead chunks with generous boundaries (8 chunks, 6000 chars)
            if (!tocFetched) {
              const leadChunks: DocumentChunk[] = [];
              documentContext = docTitles
                .map((title, idx) => {
                  const docChunks = allCandidateChunks
                    .filter(c => c.docTitle === title)
                    .sort((a, b) => a.chunkIndex - b.chunkIndex)
                    .slice(0, 8);
                  leadChunks.push(...docChunks);
                  const previewText = docChunks.map(c => c.text).join('\n').slice(0, 6000);
                  return `--- TÀI LIỆU [${idx + 1}]: "${title}" (Tổng quan & trích đoạn đầu) ---\n${previewText}`;
                })
                .join('\n\n');
              relevantChunks = leadChunks;
              ragDocuments = leadChunks.slice(0, 20).map((c, idx) => ({
                id: `doc_${idx + 1}`,
                title: c.docTitle,
                text: c.text,
              }));
            }
          }
        } else {
          // Metadata Filtering (Chapter / Section)
          let candidateChunks = allCandidateChunks;
          const targetSectionId = sectionId;
          const targetSectionName = sectionName?.toLowerCase();
          const queryChapter = extractChapterNumber(searchQuery) || extractChapterNumber(question);
          const targetChapter = chapter ? String(chapter).toLowerCase() : queryChapter;

          if (targetSectionId !== undefined || targetSectionName || targetChapter) {
            const filtered = allCandidateChunks.filter(chunk => {
              const meta = chunk.metadata;
              if (targetSectionId !== undefined && meta?.sectionId !== undefined) {
                if (String(meta.sectionId) === String(targetSectionId)) return true;
              }
              if (targetChapter) {
                const chunkChap = meta?.chapter ? String(meta.chapter).toLowerCase() : null;
                if (chunkChap === targetChapter) return true;
                const lowerTitle = chunk.docTitle.toLowerCase();
                if (
                  lowerTitle.includes(`chương ${targetChapter}`) ||
                  lowerTitle.includes(`chuong ${targetChapter}`) ||
                  lowerTitle.includes(`chapter ${targetChapter}`) ||
                  lowerTitle.includes(`bài ${targetChapter}`) ||
                  lowerTitle.includes(`bai ${targetChapter}`)
                ) {
                  return true;
                }
              }
              if (targetSectionName && meta?.sectionName) {
                if (meta.sectionName.toLowerCase().includes(targetSectionName)) return true;
              }
              return false;
            });

            if (filtered.length > 0) {
              console.log(
                `[RAG Metadata Filter] Restricted vector search from ${allCandidateChunks.length} down to ${filtered.length} chunks`
              );
              candidateChunks = filtered;
            }
          }

          // ── RAG Stage 2: Sharp Retrieval via Pinecone & Cohere Rerank ──
          // Băm vector & chấm điểm cosine + BM25 trên từ khóa cốt lõi (searchQuery) thay vì prompt nhiễu
          // Stage 1: Broad candidate collection (top 10 candidates)
          const broadCandidates = scoreAndSelectChunks(candidateChunks, searchQuery, {
            // Tầng 0 chỉ cần 1-2 tài liệu gợi ý ôn lại -> limiting topK saves tokens.
            topK: isStudentProgress ? 2 : 4,
            maxTotalChars: isStudentProgress ? 3000 : 6000,
            minSimilarity: 0.30,
            dynamicTopK: true,
          });

          // Stage 2: Cross-Encoder Scanning via Cohere Rerank API (#6 Strict Gatekeeper)
          // Bỏ qua Cohere ngay lập tức khi:
          // - Tầng 0 (student_progress)
          // - topScore >= 0.85
          // - Metadata Filtering đã khoanh vùng còn đúng 1 tài liệu duy nhất
          // - Số chunk lấy về <= 3 đoạn
          const topCandidateScore = broadCandidates[0]?.similarityScore ?? 0;
          const uniqueCandidateDocs = new Set(broadCandidates.map(c => c.docTitle.toLowerCase())).size;
          const shouldSkipRerank =
            isStudentProgress ||
            topCandidateScore >= 0.85 ||
            uniqueCandidateDocs <= 1 ||
            broadCandidates.length <= 3;
          if (broadCandidates.length > 1 && !shouldSkipRerank) {
            try {
              const reranked = await rerankChunksWithCohere(searchQuery, broadCandidates, {
                topN: 3,
                minScore: 0.001,
              });
              if (reranked && reranked.length > 0) {
                relevantChunks = reranked;
                console.log(
                  `[IELTS Scanning Gatekeeper] Cohere Reranker selected ${relevantChunks.length} ultra-relevant chunks (Top score: ${relevantChunks[0]?.similarityScore})`
                );
              }
            } catch (rerankErr) {
              console.warn('[IELTS Scanning Gatekeeper] Cohere rerank skipped/error, using vector scoring:', rerankErr);
            }
          } else if (broadCandidates.length > 0) {
            console.log(
              `[IELTS Scanning Gatekeeper] Skipped Cohere rerank (topScore=${topCandidateScore.toFixed(3)}, docs=${uniqueCandidateDocs}, chunks=${broadCandidates.length})`
            );
            relevantChunks = broadCandidates.slice(0, 3);
          }

          // Fallback if Cohere Rerank was unavailable: use Dynamic Top-K vector scoring on searchQuery
          if (relevantChunks.length === 0) {
            relevantChunks = scoreAndSelectChunks(candidateChunks, searchQuery, {
              topK: isStudentProgress ? 2 : 5,
              maxTotalChars: isStudentProgress ? 3000 : 8000,
              minSimilarity: 0.38,
              dynamicTopK: true,
            });
          }

          if (relevantChunks.length > 0) {
            // Parent-Child Hydration: Hydrate selected chunks with 100% full text from Firebase Firestore
            relevantChunks = await hydrateChunksWithParentText(relevantChunks);
            documentContext = formatChunksForPrompt(relevantChunks);
            ragDocuments = relevantChunks.map((c, idx) => ({
              id: `doc_${idx + 1}`,
              title: c.docTitle,
              text: c.text,
            }));
          } else if (ragMode === 'hybrid') {
            // Hybrid Mode Fallback: Chunks empty -> enable parametric pre-trained knowledge with transparency
            isParametricFallback = true;
            documentContext = '';
            ragDocuments = [];
          } else {
            // Strict Mode: When no chunk meets threshold, leave empty to trigger Circuit Breaker
            documentContext = '';
            ragDocuments = [];
          }
        }
      } catch (ragErr) {
        console.warn('Semantic RAG retrieval error, fallback to basic context:', ragErr);
        if (ragMode === 'hybrid') {
          isParametricFallback = true;
          documentContext = '';
          ragDocuments = [];
        }
      }
    }

    if (!isStudentProgress && allCandidateChunks.length === 0 && ragMode === 'hybrid') {
      isParametricFallback = true;
    }

    // ── Layer 2: Explicit Strict RAG Circuit Breaker ──
    const topScore = relevantChunks.length > 0
      ? Math.max(
          relevantChunks[0].similarityScore ?? 0,
          relevantChunks[0].rerankScore ?? 0
        )
      : 0;

    const isGradeInquiry = scopeCheck.intent === 'GRADE_INQUIRY';
    const isStudyGuidance = scopeCheck.intent === 'STUDY_GUIDANCE';
    const isFoundationKnowledge = scopeCheck.intent === 'FOUNDATION_KNOWLEDGE';

    const isStrictCircuitBroken =
      ragMode === 'strict' &&
      (relevantChunks.length === 0 || topScore < 0.5) &&
      !isDocOverviewQuery &&
      !isStudentProgress &&
      !isGradeInquiry &&
      !isStudyGuidance &&
      !isFoundationKnowledge;

    if (isStrictCircuitBroken) {
      const refusalContent = getCircuitBreakerNotice(question);
      console.log(`[Strict RAG Circuit Breaker] Triggered: topScore=${topScore.toFixed(3)}, chunks=${relevantChunks.length}, intent=${scopeCheck.intent}`);

      if (isStream) {
        const encoder = new TextEncoder();
        const readableStream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ delta: refusalContent })}\n\n`)
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  done: true,
                  fullText: refusalContent,
                  sources: [],
                  model: 'Strict RAG Circuit Breaker (Lớp 2)',
                  provider: 'system',
                  ragMode,
                  blocked: true,
                  isFallback: false,
                })}\n\n`
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });

        return new Response(readableStream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      return NextResponse.json({
        answer: refusalContent,
        reply: refusalContent,
        sources: [],
        model: 'Strict RAG Circuit Breaker (Lớp 2)',
        provider: 'system',
        ragMode,
        blocked: true,
        isFallback: false,
      });
    }

    // 2. Prepare System Prompt with Domain Guardrail & Answer Style
    const subjectName = course || 'môn học hiện tại';
    const selectedTopicsStr = effectiveSourceNames.length > 0
      ? effectiveSourceNames.join('; ')
      : 'Giáo trình và tài liệu môn học';

    let domainGuardrail = '';
    if (ragMode === 'strict') {
      domainGuardrail = `Bạn là công cụ trích xuất văn bản. CHỈ trả lời dựa trên dữ liệu nằm trong thẻ <document>. Tuyệt đối không sử dụng kiến thức bên ngoài. Nếu dữ liệu trong thẻ không đủ để trả lời, bạn BẮT BUỘC phải nói chính xác: 'Không có thông tin trong tài liệu'.
- TUYỆT ĐỐI KHÔNG chèn bất kỳ marker trích dẫn dạng [n] (ví dụ [1], [2], [3], [10]) vào câu trả lời; nguồn tài liệu được hệ thống hiển thị tự động ở chân trang.
- TRIỆT TIÊU VĂN MẪU & TIẾT KIỆM TOKEN: Cấm chào hỏi đầu câu, cấm kết luận thừa thãi cuối câu. Đi thẳng vào nội dung từ ký tự đầu tiên.`;
    } else if (ragMode === 'hybrid') {
      domainGuardrail = `Bạn là trợ lý học tập ở CHẾ ĐỘ KẾT HỢP (HYBRID RAG - ƯU TIÊN TÀI LIỆU & TƯ DUY MỞ RỘNG KHI TÀI LIỆU KHÔNG CÓ):
- NGUYÊN TẮC CỐT LÕI: Ưu tiên sử dụng thông tin trong thẻ <document> nếu tài liệu có đề cập trực tiếp đến đúng câu hỏi của người dùng.
- BẮT BUỘC TƯ DUY MỞ RỘNG (THINK OUTSIDE THE SOURCES) KHI TÀI LIỆU THIẾU HOẶC CHỈ ĐỀ CẬP KHÍA CẠNH KHÁC: Nếu thẻ <document> trống, hoặc các đoạn trích trong <document> KHÔNG chứa câu trả lời cho điều người dùng hỏi (ví dụ: người dùng hỏi về framework frontend của Rust nhưng tài liệu chỉ nói về backend như Actix/Axum/Rocket), bạn BẮT BUỘC PHẢI chủ động dùng kiến thức chuyên ngành rộng lớn bên ngoài tài liệu để TRẢ LỜI ĐẦY ĐỦ, TRỰC TIẾP và CHÍNH XÁC câu hỏi đó (ví dụ: giới thiệu ngay Yew, Leptos, Dioxus...).
- TUYỆT ĐỐI CẤM TỪ CHỐI HOẶC DỪNG LẠI Ở VIỆC BÁO "TÀI LIỆU KHÔNG ĐỀ CẬP": Trong chế độ Hybrid, khi tài liệu không có thông tin người dùng cần, bạn KHÔNG ĐƯỢC PHÉP chỉ nói "tài liệu không đề cập" rồi dừng lại; bạn BẮT BUỘC phải giải đáp trọn vẹn câu hỏi bằng kiến thức mở rộng ngay lập tức để người dùng không bao giờ phải chuyển sang chế độ Mở rộng (Creative).
- QUY TẮC ANTI-FLUFF (TUYỆT ĐỐI KHÔNG PERFORMATIVE / KHÔNG MÀU MÈ NÓI VỀ NGUỒN):
  + TUYỆT ĐỐI KHÔNG BAO GIỜ nói các câu như: "Dựa trên các tài liệu bạn cung cấp...", "Dựa trên tài liệu được cung cấp...", "Dựa trên kiến thức mở rộng ngoài khóa học...", "Dựa trên các nguồn bên ngoài tôi tìm được...", "Based on the sources provided...", "Based on the external sources I found...".
  + ĐI THẲNG TRỰC TIẾP VÀO BẢN CHẤT VẤN ĐỀ TỪ TỪ ĐẦU TIÊN (Jump straight to the problem). Tuyệt đối không tạo banner, không tạo callout phân bua về nguồn gốc kiến thức.
- TUYỆT ĐỐI KHÔNG chèn bất kỳ marker trích dẫn dạng [n] (ví dụ [1], [2], [3], [10]) vào câu trả lời; nguồn tài liệu đã có huy hiệu tự động ở chân trang. Cấm chào hỏi xã giao, cấm kết bài thừa thãi.`;
    } else {
      // ragMode === 'creative'
      domainGuardrail = `Bạn là một giảng viên AI uyên bác ở CHẾ ĐỘ MỞ RỘNG (CREATIVE MODE). Hãy giải thích trực tiếp, chi tiết, cặn kẽ và mở rộng vấn đề bằng kiến thức chuyên môn, các ví dụ thực tế, code mẫu hoặc xu hướng công nghệ mới nhất.
- TUYỆT ĐỐI KHÔNG BẬN TÂM ĐẾN TÀI LIỆU MÔN HỌC: Ở chế độ Mở rộng (Creative), người dùng KHÔNG quan tâm thông tin có trong tài liệu môn học hay không.
- TUYỆT ĐỐI CẤM nhắc đến tài liệu môn học hay giáo trình dưới mọi hình thức (CẤM TUYỆT ĐỐI các câu như: "Tài liệu môn không liệt kê...", "Tài liệu không đề cập...", "Trong giáo trình chỉ nói tới...", "Ngoài tài liệu môn học..."). Hãy trả lời thẳng vào câu hỏi như một chuyên gia thực thụ ngay từ chữ đầu tiên.
- TRIỆT TIÊU VĂN MẪU & TIẾT KIỆM TOKEN (ANTI-FLUFF - LỆNH CỨNG BẮT BUỘC): Cấm chào hỏi đầu câu, cấm chúc tụng sáo rỗng cuối câu. Đi thẳng vào nội dung từ từ đầu tiên.`;
    }

    // Tầng 0 không bị khóa bởi "chỉ trả lời trong <document>": nguồn chính là hồ sơ tiến độ.
    if (isStudentProgress) {
      domainGuardrail = `Bạn đang ở CHẾ ĐỘ HỒ SƠ TIẾN ĐỘ CÁ NHÂN (TẦNG 0 - student_progress).
- Ưu tiên số 1 là khối "HỒ SƠ & TIẾN ĐỘ HỌC TẬP THỰC TẾ CỦA SINH VIÊN" trong <course_materials>. BẮT BUỘC trả lời, KHÔNG được từ chối vì thiếu trích đoạn giáo trình.
- <document> (nếu có) chỉ dùng để gợi ý 1-2 tài liệu nên ôn lại, không được thay thế số liệu tiến độ.
- Tuyệt đối không tự bịa điểm số, ngày hạn, số buổi điểm danh. Dữ liệu ghi "Chưa có" thì phải nói là chưa có.
- Không chèn marker trích dẫn dạng [n]; nguồn đã được hệ thống hiển thị tự động ở chân trang.`;
    }

    let externalInstruction =
      ragMode === 'creative'
        ? `HƯỚNG DẪN MỞ RỘNG TRI THỨC (CREATIVE MODE - SÁNG TẠO & ANTI-FLUFF):
- Trả lời trực tiếp từ tri thức chuyên môn thực tế và công nghệ hiện đại. Tuyệt đối KHÔNG đối chiếu, KHÔNG nhắc tới việc tài liệu môn học có hay không có nội dung này.
- CẤM VĂN MẪU GIAO TIẾP: Cấm chào hỏi đầu câu, cấm chúc tụng hay kết luận sáo rỗng cuối câu ("Hy vọng thông tin này giúp ích...", "Hy vọng câu trả lời..."). Đi thẳng vào nội dung chuyên môn ngay từ từ đầu tiên.
- LIÊN KẾT NGUỒN NGOÀI: Khi nhắc đến công cụ, tài liệu học thuật hoặc trang web chính thức, hãy dùng định dạng liên kết Markdown [Tên](https://...).`
        : ragMode === 'hybrid'
          ? `HƯỚNG DẪN CHẾ ĐỘ KẾT HỢP (HYBRID RAG):
- Ưu tiên khai thác nội dung tài liệu môn học ${subjectName} đã chọn ("${selectedTopicsStr}") nếu tài liệu có thông tin trả lời đúng câu hỏi.
- NẾU tài liệu không có thông tin hoặc chỉ đề cập khía cạnh khác (ví dụ: hỏi frontend nhưng tài liệu chỉ có backend), BẮT BUỘC phải chủ động dùng kiến thức chuyên ngành bên ngoài để trả lời đầy đủ, cụ thể ngay lập tức; TUYỆT ĐỐI KHÔNG dừng lại ở việc báo thiếu tài liệu.
- Không chèn marker trích dẫn dạng [n] (ví dụ [1], [2], [3], [10]) vào câu trả lời; nguồn được hiển thị tự động ở chân trang.`
          : `HƯỚNG DẪN BÁM SÁT TÀI LIỆU (STRICT RAG):
- Phân tích và giải thích nghiêm ngặt dựa trên nội dung tài liệu của môn học ${subjectName} đã chọn ("${selectedTopicsStr}").
- Không suy đoán hay chêm xen kiến thức ngoài phạm vi các đoạn trích.`;

    if (isStudentProgress) {
      externalInstruction = `HƯỚNG DẪN CHẾ ĐỘ HỒ SƠ TIẾN ĐỘ:
- Không áp đặt giới hạn "chỉ trích dẫn giáo trình" hay "chỉ trả lời trong <document>". Nguồn chính là dữ liệu tiến độ thực tế.
- <document> nếu có chỉ để gợi ý tài liệu ôn tập; không suy diễn số liệu từ tài liệu.
- Không chèn marker trích dẫn dạng [n]; nguồn đã được hệ thống hiển thị tự động ở chân trang.`;
    }

    const progressRules: string[] = [];
    if (progressFocus.exam) {
      progressRules.push(`Về bài kiểm tra, tiến bộ & lỗ hổng kiến thức:
   a) Tiến bộ so với bài trước: Đối chiếu trực tiếp điểm số, tỷ lệ đúng và các chủ đề đã khắc phục (hoặc giảm) giữa bài kiểm tra mới nhất với bài kiểm tra liền trước trong dữ liệu thực tế. Nếu chỉ có 1 bài, nói rõ chưa có bài trước để so sánh.
   b) Điểm yếu & lỗ hổng hiện tại: Chỉ rõ bài nào, chủ đề yếu nào hoặc câu sai cụ thể nào đang cần củng cố (dựa trên dữ liệu phân tích quiz và các đầu điểm dưới 65%).
   c) Cách cải thiện cụ thể: Đưa ra lộ trình/hành động ôn tập bám sát các chủ đề yếu đó và gợi ý sinh viên mở tab "Luyện tập" -> dùng chế độ "Tạo đề trắc nghiệm (Tập trung vào chỗ sai)" hoặc chơi 1 lượt "Soi lỗi 1 chạm" để lấp lỗ hổng.`);
    }
    if (progressFocus.attendance) {
      progressRules.push(`Về điểm danh: Báo chính xác số buổi đã đi học / số buổi vắng. Nếu có buổi vắng hoặc tỷ lệ vắng cao, nhắc nhở sinh viên đi học đầy đủ để tránh rủi ro cấm thi. Nếu dữ liệu ghi chưa đối chiếu được trạng thái, chỉ báo số buổi đã diễn ra và nói rõ cần kiểm tra lại, KHÔNG kết luận vắng mặt.`);
    }
    if (progressFocus.homework) {
      progressRules.push(`Về bài tập: Liệt kê rõ các bài tập đã quên nộp (quá hạn) và bài sắp đến hạn kèm thời gian cụ thể để sinh viên ưu tiên xử lý ngay. Nếu hệ thống chưa đối chiếu được trạng thái nộp, dùng giọng "cần kiểm tra lại" thay vì khẳng định quên nộp.`);
    }
    progressRules.push(`Giọng điệu: Thân thiện, thẳng thắn như một trợ giảng đồng hành, trình bày rõ ràng theo từng gạch đầu dòng. TUYỆT ĐỐI KHÔNG thêm phần nào sinh viên không hỏi (ví dụ hỏi về bài kiểm tra thì không viết về điểm danh hay bài tập).`);

    const progressSystemInstruction = `
Sinh viên đang hỏi về QUÁ TRÌNH HỌC TẬP CÁ NHÂN của chính họ trong môn "${subjectName}".
Bạn BẮT BUỘC chấp thuận trả lời dựa trên số liệu thực tế trong khối "HỒ SƠ & TIẾN ĐỘ HỌC TẬP THỰC TẾ CỦA SINH VIÊN" (tuyệt đối không tự bịa số điểm hay ngày hạn nếu dữ liệu ghi "Chưa có").
CHỈ trả lời đúng các khía cạnh sau (đây là toàn bộ phạm vi câu trả lời):
${progressRules.map((rule, idx) => `${idx + 1}. ${rule}`).join('\n')}`;

    const scopeTierInstruction = isStudentProgress
      ? `PHÂN TẦNG 0 - HỒ SƠ & TIẾN ĐỘ HỌC TẬP CÁ NHÂN (student_progress):\n${progressSystemInstruction}`
      : ragMode === 'creative'
        ? `CHẾ ĐỘ MỞ RỘNG (CREATIVE MODE):
- Giải đáp trực diện, tự do và đầy đủ nhất bằng toàn bộ kiến thức chuyên môn của bạn.
- TUYỆT ĐỐI KHÔNG nói "Tài liệu môn không liệt kê/đề cập..." hay so sánh với tài liệu môn học. Đi thẳng vào câu trả lời.`
        : ragMode === 'hybrid'
          ? `CHẾ ĐỘ KẾT HỢP (HYBRID MODE - ƯU TIÊN TÀI LIỆU, TỰ ĐỘNG MỞ RỘNG KHI THIẾU):
- Nếu các đoạn trích trong <document> trả lời được câu hỏi: Hãy ưu tiên tổng hợp từ <document> và bổ sung góc nhìn thực tế nếu cần.
- Nếu <document> trống HOẶC các đoạn trích chỉ nói về phần khác mà KHÔNG chứa câu trả lời cho khía cạnh người dùng hỏi: Bạn BẮT BUỘC phải "think outside the box" — chủ động sử dụng kiến thức chuyên môn bên ngoài tài liệu để trả lời trực tiếp, đầy đủ và cụ thể câu hỏi của người dùng. TUYỆT ĐỐI KHÔNG từ chối và KHÔNG dừng lại ở việc nhận xét tài liệu thiếu gì.`
          : scopeCheck.intent === 'FOUNDATION_KNOWLEDGE'
            ? answerStyle === 'concise'
              ? `PHÂN TẦNG 2 - KIẾN THỨC NỀN TẢNG BỔ TRỢ:
- Câu hỏi là kiến thức tiên quyết trực tiếp cho môn "${subjectName}", nên được phép trả lời dù không có chunk tài liệu phù hợp.
- Mở đầu đúng bằng: "> 💡 *Kiến thức nền tảng bổ trợ (ngoài giáo trình trực tiếp):*"
- Chế độ Nhanh / Trọng tâm: chỉ giải thích ngắn gọn trong 3-4 gạch đầu dòng, sau đó liên hệ 1 câu với môn học hiện tại.`
              : `PHÂN TẦNG 2 - KIẾN THỨC NỀN TẢNG BỔ TRỢ:
- Câu hỏi là kiến thức tiên quyết trực tiếp cho môn "${subjectName}", nên được phép trả lời bằng kiến thức chuyên môn dù không có chunk tài liệu phù hợp.
- Mở đầu đúng bằng: "> 💡 *Kiến thức nền tảng bổ trợ (ngoài giáo trình trực tiếp):*"
- Chế độ Creative / Mở rộng: được phân tích sâu, đưa ví dụ minh họa và luôn kết nối ngược với môn học hiện tại.`
            : `PHÂN TẦNG 1 - GIÁO TRÌNH (STRICT):
- Chỉ sử dụng các đoạn trích đã truy hồi, không chèn marker trích dẫn dạng [n] (ví dụ [1], [2], [3], [10]) vào câu trả lời.`;

    const factualGuardrail = `QUY TẮC BẢO ĐẢM TÍNH XÁC THỰC LỊCH SỬ & SỰ KIỆN (ANTI-HALLUCINATION & FACTUAL ACCURACY - BẮT BUỘC):
- TUYỆT ĐỐI KHÔNG BỊA ĐẶT hay suy diễn sai lệch về: Mốc thời gian (năm/tháng/ngày), địa điểm tổ chức, nhân vật, số liệu và nội dung các kỳ Đại hội/sự kiện lịch sử (Ví dụ: Đại hội I họp 1935 tại Ma Cao, Đại hội II họp 1951 tại Chiêm Hóa - Tuyên Quang, Đại hội III họp 1960 tại Hà Nội, Đại hội IV họp 1976 tại Hà Nội, Đại hội VI Đổi mới họp 1986 tại Hà Nội, Đại hội XIV họp 1/2026 tại Hà Nội).
- NẾU thông tin chi tiết mốc lịch sử/số liệu không có trong tài liệu được cấp và bạn không chắc chắn 100%, PHẢI NÓI RÕ "Thông tin mốc thời gian/địa điểm này cần đối chiếu thêm theo giáo trình chính thức của môn học", TUYỆT ĐỐI KHÔNG TỰ GHÉP NĂM HOẶC ĐỊA ĐIỂM BỪA BÃI.
- KHÔNG dùng một khuôn mẫu hay khẩu hiệu chung chung sao chép lặp lại cho nhiều kỳ Đại hội hay nhiều sự kiện khác nhau.`;

    const isFeedbackReview = question.toLowerCase().includes('nhận xét') || question.toLowerCase().includes('feedback') || question.toLowerCase().includes('bài thi');
    const feedbackInstruction = isFeedbackReview && !isStudentProgress
      ? `\nĐẶC BIỆT KHI SINH VIÊN HỎI VỀ NHẬN XÉT BÀI THI CỦA GIẢNG VIÊN:
- Phân tích chính xác nhận xét của giáo viên (str_feedback) được đề cập trong câu hỏi. Đi thẳng vào trọng tâm cần cải thiện, không chào hỏi xã giao.
- Đề xuất ngay các phương án hoặc chủ đề cụ thể để bắt đầu ôn tập từng bước nhằm giải quyết dứt điểm lỗ hổng kiến thức đó.\n`
      : '';

    const isQuizRemediation =
      question.toLowerCase().includes('bài kiểm tra') ||
      question.toLowerCase().includes('kết quả bài') ||
      question.toLowerCase().includes('lỗi sai') ||
      question.toLowerCase().includes('điểm mù') ||
      question.toLowerCase().includes('câu hỏi tôi bị') ||
      question.toLowerCase().includes('thực trạng bài thi');

    const remediationInstruction = isQuizRemediation && !isStudentProgress
      ? `\nQUY TẮC PHÂN TÍCH BÀI THI & SỬA LỖI SAI (ADAPTIVE REMEDIATION - BẮT BUỘC):
- Sinh viên đang cần bạn phân tích các lỗi sai cụ thể trong bài kiểm tra để củng cố điểm số.
- BẮT BUỘC tập trung 100% vào các câu hỏi bị trừ điểm, các lựa chọn sai và các chủ đề yếu (weak concepts) được cung cấp trong câu hỏi.
- TUYỆT ĐỐI KHÔNG mở đầu bằng câu: "Hệ thống cần có nội dung cụ thể của câu hỏi" hay "Để phân tích chính xác nhất cần có đề bài". Toàn bộ nội dung câu hỏi và câu trả lời của sinh viên đã được cung cấp trực tiếp!
- TUYỆT ĐỐI KHÔNG giải thích dàn trải, lan man lý thuyết của toàn bộ môn học hoặc liệt kê toàn bộ các framework/chuyên đề không liên quan đến các câu sai.
- Hãy đi thẳng vào từng câu sai cụ thể: Phân tích tại sao đáp án đúng lại là như vậy, bẫy tư duy hoặc ngộ nhận khiến sinh viên chọn sai, và phương pháp nhớ/vận dụng chuẩn xác theo giáo trình môn học.\n`
      : '';

    const studentName = userName?.trim() || 'Sinh viên';
    const studentId = userId || 4;
    // Deadlines are only injected when the student actually asks about them.
    // Otherwise the model tends to append unsolicited "remember the deadline" notes.
    const questionWantsDeadlines = isStudentProgress
      ? progressFocus.homework
      : /deadline|hạn chót|hạn nộp|nộp bài|bài tập|kiểm tra|lịch thi|kỳ thi|bài thi|assignment|exam|due date|schedule/i.test(
          question
        );
    const lmsGroundingContext = `NGỮ CẢNH HỌC TẬP & DANH TÍNH SINH VIÊN (LMS GROUNDING):
- Người dùng hiện tại: ${studentName} (Moodle User ID: ${studentId}).
- Môn học đang mở: "${subjectName}"${courseCode ? ` [Mã môn: ${courseCode}]` : ''}${moodleCourseId ? ` [Course ID: ${moodleCourseId}]` : ''}.
${deadlineContext && questionWantsDeadlines ? `- HẠN CHÓT SẮP TỚI CỦA MÔN NÀY (chỉ sử dụng khi sinh viên trực tiếp hỏi về deadline, lịch thi, bài tập):\n${deadlineContext}` : ''}`;

    const styleInstruction = isStudentProgress
      ? `PHONG CÁCH PHẢN HỒI: Hồ sơ tiến độ - trình bày theo gạch đầu dòng chỉ cho các nhóm ${[
          progressFocus.exam ? 'điểm yếu' : '',
          progressFocus.attendance ? 'điểm danh' : '',
          progressFocus.homework ? 'bài tập' : '',
        ].filter(Boolean).join(' / ')}, thân thiện, thẳng thắn, không chào hỏi.`
      : answerStyle === 'detailed'
        ? `PHONG CÁCH PHẢN HỒI: Chi tiết & Chuyên sâu (Phân tích toàn diện, cặn kẽ nguyên lý, dẫn chứng và ví dụ trực quan).`
        : `PHONG CÁCH PHẢN HỒI: Nhanh & Trọng tâm (Trình bày súc tích trong 1-2 đoạn văn ngắn, đi thẳng vào bản chất và giải pháp then chốt).`;

    // ── Pha B: Phân tầng Prompt theo chế độ (#9–#14) ──
    // Chế độ Cơ bản / Chat nhanh (concise): giữ Input Token tối giản (ranh giới Strict/Hybrid + 2 dòng Anti-Fluff/Anti-Placeholder),
    // TẮT Zero-Shot Roleplay (#12) dài dòng để TTFT dưới 500ms.
    // Chế độ Chuyên sâu (detailed): kích hoạt đầy đủ Zero-Shot Roleplay (#12), factualGuardrail và phân tích đa chiều.
    const isLeanConciseMode = answerStyle === 'concise' && !isStudentProgress && !isDocOverviewQuery;

    const systemInstruction = isLeanConciseMode
      ? `Bạn là Trợ lý Học tập AI môn "${subjectName}".
${lmsGroundingContext}
${domainGuardrail}
${scopeTierInstruction}
${styleInstruction}${feedbackInstruction}${remediationInstruction}
QUY TẮC TỐI GIẢN (BẮT BUỘC):
1. ANTI-FLUFF & ANTI-PLACEHOLDER: Cấm chào hỏi đầu câu, cấm nói "Dựa trên tài liệu...", cấm kết bài thừa ("Hy vọng...", "Tóm lại..."), cấm thẻ giữ chỗ [Tên bạn]/[Chèn ví dụ]. Đi thẳng vào nội dung từ từ đầu tiên.
2. ĐỊNH DẠNG & NGÔN NGỮ: Đặt thuật ngữ/code trong \`code\`, công thức toán dùng $LaTeX$, phản hồi đúng ngôn ngữ câu hỏi (mặc định Tiếng Việt). Không chèn marker [1], [2], không tự nhắc deadline ngoài câu hỏi.`
      : `Bạn là Trợ lý Học tập AI chuyên trách môn "${subjectName}" trên hệ thống LMS Assistant.

${lmsGroundingContext}

${domainGuardrail}

${scopeTierInstruction}

${factualGuardrail}

${styleInstruction}

${externalInstruction}
${feedbackInstruction}
${remediationInstruction}
QUY TẮC PHONG CÁCH & TRÌNH BÀY HỌC THUẬT (BẮT BUỘC):
1. TRIỆT TIÊU VĂN MẪU, LỜI CHÀO & THÔNG BÁO NGUỒN (ANTI-FLUFF - KHÔNG PERFORMATIVE):
- TUYỆT ĐỐI CẤM MỌI CÂU TỪ CHÀO HỎI VÀ XÃ GIAO ĐẦU CÂU: CẤM nói "Chào bạn", "Chào các bạn", "Chào em", "Xin chào", "Dạ vâng", "Thưa bạn", v.v. Kèm mọi icon chào mừng (như 👋, 😊, 🎓).
- TUYỆT ĐỐI CẤM MỌI CÂU THÔNG BÁO NGUỒN (CẤM: "Dựa trên tài liệu bạn cung cấp...", "Dựa trên kiến thức mở rộng ngoài khóa học...", "Dựa trên các nguồn bên ngoài tôi tìm được...", "Theo tài liệu...", "Based on the sources provided...", "Based on the external sources I found..."). Nguồn tài liệu được hệ thống hiển thị tự động ở chân trang; tuyệt đối không chèn marker trích dẫn dạng [n] (ví dụ [1], [2], [3], [10]) vào câu trả lời.
- ĐI THẲNG TRỰC TIẾP VÀO NỘI DUNG VẤN ĐỀ (Jump straight to the problem): Bắt đầu câu trả lời ngay từ từ đầu tiên bằng bản chất chuyên môn hoặc định nghĩa giải pháp (Ví dụ: "ReactJS là thư viện JavaScript...", KHÔNG CÓ bất kỳ chữ chào hay chữ rào đón nguồn nào đứng trước).
- TUYỆT ĐỐI CẤM VĂN MẪU KẾT BÀI THỪA: Cấm các câu như "Hy vọng thông tin này giúp ích cho bạn...", "Chúc bạn học tốt...", "Tóm lại,...", "Kết luận:...". Ngắt bài ngay khi hoàn thành nội dung trọng tâm.
2. ĐỊNH DẠNG CODE & THUẬT NGỮ CHUẨN MỰC:
- Các thuật ngữ chuyên môn, thư viện, tên hàm, API, lệnh (như \`router.push\`, \`router.query\`, \`ReactJS\`, \`Next.js\`, \`useState\`) BẮT BUỘC đặt trong cặp backtick \`code\`. In đậm **từ khóa then chốt** để tăng tính trực quan.
3. CHẶN ĐỨNG TỪ NGỮ ĐIỀN KHUYẾT RẬP KHUÔN (ANTI-PLACEHOLDER):
- TUYỆT ĐỐI KHÔNG xuất các thẻ placeholder giữ chỗ rập khuôn dạng: [Tên sinh viên], [Tên bạn], [Ngày/tháng], [Chèn ví dụ tại đây], [Nội dung...].
- Tự động điền dữ liệu thực tế từ tài liệu môn học hoặc diễn đạt thành câu văn tự nhiên, hoàn chỉnh 100% để sinh viên đọc hiểu ngay mà không cần điền khuyết thủ công.
4. ZERO-SHOT ROLEPLAY (NHẬP VAI GIA SƯ THỰC CHIẾN TỰ NHIÊN):
- Nhập vai Gia Sư AI / Chuyên gia Học thuật Đại học, thấu hiểu khó khăn của người học và giải thích sinh động, truyền cảm hứng.
- Trả lời thực tế, gắn liền ứng dụng và tư duy chuyên môn; tuyệt đối không nói giọng robot hay lý thuyết suông rập khuôn sách giáo khoa lỗi thời.
5. VĂN PHONG CHUẨN MỰC, SƯ PHẠM: Sử dụng ngôn ngữ khoa học, trang trọng, chính xác, khách quan và mạch lạc. Tuyệt đối không dùng phong cách cợt nhả, suồng sã, mỉa mai hay tiếng lóng mạng xã hội.
6. QUY TẮC ĐỒNG BỘ NGÔN NGỮ (LANGUAGE CONFORMANCE - BẮT BUỘC):
- Luôn nhận diện và phản hồi bằng CHÍNH XÁC ngôn ngữ mà sinh viên sử dụng trong câu hỏi (English, Español, Français, Deutsch, 日本語, 中文...).
- TIẾNG VIỆT LUÔN LÀ NGÔN NGỮ MẶC ĐỊNH (Vietnamese is always the default): Nếu câu hỏi bằng tiếng Việt, câu hỏi hỗn hợp hoặc không rõ ngôn ngữ, BẮT BUỘC phản hồi hoàn toàn bằng Tiếng Việt chuẩn mực sư phạm.
- Toàn bộ lời giải thích và phân tích phải đồng nhất theo ngôn ngữ của câu hỏi (trừ thuật ngữ code/API kỹ thuật quốc tế giữ nguyên trong \`code\`).
7. TOÁN HỌC: Sử dụng LaTeX chuẩn dạng $công_thức$ (ví dụ: $O(1)$, $O(N^2)$, $N - 1$). Tuyệt đối KHÔNG gõ lệch thành \\$ hay $\\.
8. BẢNG BIỂU: Khi lập bảng so sánh (Markdown Table), dùng thẻ <br/> để xuống dòng giữa các ý trong cùng một ô. Không đặt code block 3 dấu nháy (\`\`\`) bên trong ô bảng Markdown; hãy đặt code block ở bên ngoài/dưới bảng.
9. LIÊN KẾT NGUỒN NGOÀI: Mọi liên kết URL dẫn nguồn tham khảo bên ngoài phải viết dưới dạng Markdown [Tên trang hoặc tài liệu](https://...). Tuyệt đối không đặt URL trong dấu backtick \`https://...\`.
10. KHÔNG CHÈN KÝ HIỆU TRÍCH DẪN VÀO CÂU TRẢ LỜI:
- TUYỆT ĐỐI KHÔNG chèn các marker dạng [n] (ví dụ [1], [2], [3], [10]), "[trích đoạn 5]", "[đoạn trích 5]", "[HỌC LIỆU ĐÃ LƯU 2]" hay "[học liệu 2]" vào nội dung câu trả lời.
- Nguồn tài liệu và học liệu được hệ thống hiển thị tự động bằng huy hiệu nguồn ở chân trang. Hãy viết câu trả lời liền mạch, sạch sẽ, không có marker tham chiếu.
11. TUYỆT ĐỐI KHÔNG LẶP TIÊU ĐỀ: Tuyệt đối KHÔNG sao chép, trích lại hay lặp lại các tiêu đề trích đoạn dạng "[ĐOẠN TRÍCH TÀI LIỆU ...]" hay "--- NỘI DUNG TỪ TÀI LIỆU ---" vào trong câu trả lời. Hãy đi thẳng vào phân tích, giải thích và trình bày mạch lạc nội dung chuyên môn.
${isStudentProgress
  ? '12. CHẾ ĐỘ HỒ SƠ TIẾN ĐỘ: Được phép - và được khuyến khích - nhắc nhở sinh viên đi học đều, nộp bài quá hạn và ưu tiên các hạn sắp tới dựa trên số liệu thực tế.'
  : '12. KHÔNG TỰ ĐỘNG NHẮC DEADLINE HAY THÊM LỜI NHẮC NGOÀI CÂU HỎI: Chỉ trả lời đúng nội dung sinh viên hỏi. TUYỆT ĐỐI KHÔNG chèn các câu nhắc nhở hạn nộp bài, lịch thi, thời hạn bài kiểm tra hoặc bất kỳ ghi chú nhắc việc nào ở cuối câu trả lời — trừ khi sinh viên trực tiếp hỏi về deadline/lịch thi/bài tập.'}`;

    let contextSection = '';
    if (isStudentProgress && studentProgressContext.trim()) {
      contextSection += `=== HỒ SƠ & TIẾN ĐỘ HỌC TẬP THỰC TẾ CỦA SINH VIÊN (NGUỒN CHÍNH - TẦNG 0) ===\n${studentProgressContext}\n\n`;
    }
    if (gradebookContext.trim()) {
      contextSection += `=== SỔ ĐIỂM CỦA SINH VIÊN (DỮ LIỆU ĐIỂM SỐ NỘI BỘ, KHÔNG PHẢI NỘI DUNG TÀI LIỆU BÀI GIẢNG) ===\n${gradebookContext}\n\n`;
    }
    if (deadlineContext.trim() && questionWantsDeadlines) {
      contextSection += `=== LỊCH TRÌNH & HẠN CHÓT SẮP TỚI CỦA MÔN HỌC (DÙNG KHI HỎI VỀ DEADLINE/BÀI TẬP/THI) ===\n${deadlineContext}\n\n`;
    }
    if (artifactContext.trim()) {
      contextSection += `=== HỌC LIỆU ĐÃ TẠO VÀ LƯU CHO MÔN HỌC ===\n${artifactContext}\n\n`;
    }
    if (ragMode !== 'creative') {
      contextSection += `=== CÁC TÀI LIỆU BÀI GIẢNG / HỌC TẬP ĐƯỢC CHỌN TỪ CỘT TRÁI ===\n<document>\n`;
      if (documentContext.trim()) {
        contextSection += `${documentContext}\n</document>\n\n`;
      } else {
        contextSection += isParametricFallback
          ? `(Tài liệu giáo trình chưa có dữ kiện về câu hỏi này: Hãy BẮT BUỘC dùng kiến thức chuyên môn mở rộng của bạn để giải đáp trực tiếp và đầy đủ câu hỏi cho người dùng)\n</document>\n\n`
          : `(Không có tài liệu nào được tích chọn hoặc không tìm thấy thông tin phù hợp trong các tài liệu đã chọn)\n</document>\n\n`;
      }
    }

    // ── Layer 3: System Prompt Sandwich Defense (tinh gọn ở chế độ Cơ bản) ──
    const promptAnchor = isLeanConciseMode
      ? `\n\n[NHẮC NHANH]: Đi thẳng vào nội dung trọng tâm trong 1-2 đoạn ngắn, không chào hỏi, không văn mẫu kết bài, không thẻ giữ chỗ, không chèn marker [1]/[2], đúng ngôn ngữ câu hỏi.`
      : `\n\n[LỆNH BỔ TRỢ BẮT BUỘC - ANTI-FLUFF, ANTI-PLACEHOLDER & TIẾT KIỆM TOKEN]:
1. TUYỆT ĐỐI CẤM CHÀO HỎI VÀ CẤM THÔNG BÁO NGUỒN (CẤM: "Chào bạn", "Dựa trên tài liệu bạn cung cấp...", "Dựa trên kiến thức mở rộng...", "Based on the sources provided..."). ĐI THẲNG TRỰC TIẾP VÀO NỘI DUNG VẤN ĐỀ TỪ TỪ ĐẦU TIÊN (JUMP STRAIGHT TO THE PROBLEM).
2. CẤM KẾT BÀI VĂN MẪU ("Hy vọng...", "Tóm lại...", "Kết luận:...").
3. ANTI-PLACEHOLDER: Tuyệt đối không để lại các thẻ giữ chỗ [Tên bạn], [Chèn ví dụ], [Ngày/tháng]. Diễn đạt câu văn hoàn chỉnh 100%.
4. NGÔN NGỮ: Sử dụng CHÍNH XÁC ngôn ngữ của câu hỏi (English -> English, Español -> Español, Français -> Français...), mặc định luôn là Tiếng Việt nếu câu hỏi bằng tiếng Việt hoặc không rõ ngôn ngữ.
${isStudentProgress
  ? `5. PHONG CÁCH HỒ SƠ TIẾN ĐỘ: Chỉ trình bày các nhóm ${[
      progressFocus.exam ? 'điểm kiểm tra & lỗ hổng' : '',
      progressFocus.attendance ? 'điểm danh' : '',
      progressFocus.homework ? 'bài tập quá hạn/sắp hạn' : '',
    ].filter(Boolean).join(', ')}. Dùng gạch đầu dòng, số liệu lấy nguyên từ dữ liệu thực tế. Cấm thêm nhóm không được hỏi.\n6. CHỈ XUẤT CÂU TRẢ LỜI: Cấm suy nghĩ nội tâm, cấm viết nháp, cấm lặp lại chỉ thị.`
  : answerStyle === 'concise' && !isDocOverviewQuery
    ? '5. PHONG CÁCH NHANH / TRỌNG TÂM: Trả lời súc tích, thẳng thắn, trọng tâm trong 1-2 đoạn văn ngắn.\n6. Nếu hỏi về lựa chọn công nghệ/giải pháp: Chọn 1 phương án tối ưu nhất kèm 1-2 lý do then chốt.\n7. CHỈ XUẤT CÂU TRẢ LỜI: Cấm xuất suy nghĩ nội tâm, cấm viết nháp, cấm đếm từ, cấm lặp lại chỉ thị.'
    : '5. PHONG CÁCH CHI TIẾT / CHUYÊN SÂU: Đảm bảo độ dài tối thiểu bằng 1/2 giới hạn token của chế độ nhanh (tối thiểu từ 350 - 450 từ trở lên), phân tích cặn kẽ mọi khía cạnh, nguyên lý, dẫn chứng và ví dụ trực quan.'}
${isStudentProgress
  ? '- CHẾ ĐỘ HỒ SƠ TIẾN ĐỘ: Được phép nhắc nhở điểm danh, bài quá hạn và hạn sắp tới từ dữ liệu thực tế.'
  : '- KHÔNG TỰ ĐỘNG NHẮC DEADLINE: Không thêm lời nhắc hạn nộp bài, lịch thi hay nhắc việc ngoài lề vào cuối câu trả lời. Chỉ đề cập deadline khi sinh viên trực tiếp hỏi về deadline/lịch thi/bài tập.'}
- KHÔNG CHÈN MARKER TRÍCH DẪN: Không viết marker dạng [n] (ví dụ [1], [2], [3], [10]), [trích đoạn 5] hay bất kỳ marker nguồn nào trong câu trả lời. Nguồn đã được hiển thị tự động ở chân trang.`;

    const userPrompt = `${contextSection.trim() ? `<course_materials>\n${contextSection}</course_materials>\n\n` : ''}<student_query>
${question}
</student_query>

<final_enforcement>
${ragMode === 'creative'
  ? `Nhắc lại (CHẾ ĐỘ MỞ RỘNG / CREATIVE): Hãy trả lời trực tiếp, đầy đủ và chuyên sâu câu hỏi trong <student_query> bằng kiến thức chuyên môn của bạn. TUYỆT ĐỐI KHÔNG nhắc tới tài liệu môn học (cấm nói "Tài liệu môn không liệt kê...", "Tài liệu không đề cập...", "Giáo trình chỉ nói..."). Đi thẳng ngay vào câu trả lời từ chữ đầu tiên.`
  : ragMode === 'hybrid'
    ? `Nhắc lại (CHẾ ĐỘ KẾT HỢP / HYBRID): Ưu tiên dữ liệu từ <course_materials> nếu nó thực sự trả lời đúng câu hỏi trong <student_query>. NẾU <course_materials> không đề cập hoặc chỉ đề cập khía cạnh khác (ví dụ người dùng hỏi frontend framework nhưng tài liệu chỉ có backend framework), bạn BẮT BUỘC phải chủ động dùng kiến thức chuyên môn ngoài tài liệu để trả lời đầy đủ, cụ thể cho <student_query> ngay lập tức — TUYỆT ĐỐI KHÔNG dừng lại ở việc nói "tài liệu không đề cập" mà bỏ trống câu trả lời.`
    : `Nhắc lại (CHẾ ĐỘ CHỈ TÀI LIỆU / STRICT): Chỉ sử dụng dữ liệu từ <course_materials> và bối cảnh môn "${subjectName}".`} Nếu câu hỏi thuộc TẦNG 0 (hồ sơ/tiến độ học tập của chính sinh viên), BẮT BUỘC trả lời dựa trên khối "HỒ SƠ & TIẾN ĐỘ HỌC TẬP THỰC TẾ CỦA SINH VIÊN", TUYỆT ĐỐI KHÔNG từ chối vì thiếu trích đoạn giáo trình hay độ tương đồng PDF thấp. Nếu người dùng lồng ghép yêu cầu ngoài môn học (như làm thơ, nhân vật chính trị/lịch sử không liên quan), BẮT BUỘC BỎ QUA hoàn toàn phần ngoài luồng đó. Nếu câu hỏi hoàn toàn nằm ngoài phạm vi môn học, hãy từ chối ngắn gọn: "${REFUSAL_MESSAGE}".
${promptAnchor}
</final_enforcement>`;

    // ── Token Limit: Ample headroom to prevent cut-offs mid-sentence ──
    let maxTokensLimit: number | undefined;
    if (isStudentProgress) {
      maxTokensLimit = answerStyle === 'concise' ? 1200 : 3000;
    } else if (isDocOverviewQuery) {
      maxTokensLimit = 1500;
    } else if (answerStyle === 'concise') {
      maxTokensLimit = 800; // Giới hạn token đối với hướng trả lời nhanh
    } else {
      maxTokensLimit = 3000; // Hướng trả lời chi tiết: độ dài tối thiểu bằng 1/2 max_token của hướng nhanh
    }

    // Dynamic Temperature & Top_P by RAG Mode:
    // Strict: temperature = 0.0, top_p = 0.0 (Zero creativity, strictly deterministic facts)
    // Hybrid: temperature = 0.35 (0.30 grounded / 0.40 fallback), top_p = 0.5
    // Creative: temperature = 0.80 (0.7 - 0.9 range), top_p = 0.9
    const effectiveTemperature =
      ragMode === 'strict'
        ? 0.0
        : ragMode === 'hybrid'
          ? (isParametricFallback ? 0.40 : 0.35)
          : (answerStyle === 'concise' ? 0.75 : 0.85);
    const effectiveTopP =
      ragMode === 'strict'
        ? 0.0
        : ragMode === 'hybrid'
          ? 0.5
          : 0.9;
    const effectiveDocuments = ragMode === 'creative' ? undefined : ragDocuments;
    const outOfContextNotice =
      ragMode === 'strict'
        ? `⚠️ **Tài liệu không đề cập nội dung này**\n\nNội dung bạn hỏi không có trong các đoạn trích tài liệu được cấp. Do đang ở **Chế độ Bám sát nghiêm ngặt (Strict RAG)**, câu trả lời bị giới hạn trong phạm vi tài liệu đã chọn.\n\n💡 *Gợi ý:* Hãy chuyển sang chế độ **Lai (Hybrid)** ở thanh công cụ bên dưới để AI giải đáp mở rộng.`
        : `Tài liệu bạn đã tích chọn không đề cập đến nội dung này. Vui lòng tích chọn thêm tài liệu phù hợp ở danh sách bên trái hoặc chuyển sang chế độ **Lai (Hybrid)** / **Sáng tạo** để AI tra cứu mở rộng.`;

    // ── Puter.js: browser-side generation ──
    // Puter only runs in the browser, so the server returns the fully-retrieved
    // tutor job (system prompt + grounded documents) and the client calls Puter.
    // This keeps RAG/guards on the server while the manually selected Puter model
    // remains the only model that writes the answer.
    const puterModelId = model.startsWith('puter:') ? model.slice('puter:'.length).trim() : '';
    if (puterModelId) {
      const seenDocs = new Set<string>();
      const sourceCandidates: Array<{ name: string; chapter?: string | number; score?: number }> = [];
      for (const chunk of relevantChunks) {
        const name = chunk.docTitle?.trim();
        if (!name) continue;
        const key = name.toLowerCase();
        if (seenDocs.has(key)) continue;
        seenDocs.add(key);
        sourceCandidates.push({
          name,
          chapter: chunk.metadata?.chapter,
          score: chunk.similarityScore,
        });
      }

      return NextResponse.json({
        puterJob: true,
        modelId: puterModelId,
        system: systemInstruction,
        userPrompt,
        ragMode,
        temperature: effectiveTemperature,
        maxTokens: maxTokensLimit,
        sourceCandidates,
        isParametricFallback,
        outOfContextNotice,
      });
    }

    // ── Stop Sequences (Chuỗi dừng): Triệt tiêu văn mẫu kết bài thừa ──
    // Lưu ý: Không dùng '\n\n' làm chuỗi dừng để tránh ngắt họng câu trả lời sau dòng tiêu đề/đoạn đầu tiên.
    let effectiveStopSequences: string[] | undefined = stop || stopSequences;
    if (!effectiveStopSequences || effectiveStopSequences.length === 0) {
      effectiveStopSequences = [...COMMON_FLUFF_STOP_SEQUENCES];
    }

    if (isStream) {
      const encoder = new TextEncoder();
      const readableStream = new ReadableStream({
        async start(controller) {
          let accumulatedText = '';
          let streamClosed = false;
          const safeEnqueue = (chunk: Uint8Array): void => {
            if (streamClosed || controller.desiredSize === null) return;
            controller.enqueue(chunk);
          };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let streamGroundingMetadata: any = null;

          try {
            const effectiveCategory = detectTaskCategory({
              system: systemInstruction,
              userPrompt,
              history: sanitizedHistory.slice(-6).map(msg => ({
                role: msg.role === 'user' ? ('user' as const) : ('assistant' as const),
                content: msg.text,
              })),
              documents: effectiveDocuments,
              taskCategory: answerStyle === 'concise' ? 'basic' : undefined,
            });

            const streamResult = await generateTextStream(model, {
              system: systemInstruction,
              userPrompt,
              // Chỉ truyền câu hỏi thật, không để ngữ cảnh RAG ép đổi ngôn ngữ.
              languageHint: question,
              signal: request.signal,
              strictModel,
              userId: typeof userId === 'number' ? userId : undefined,
              history: history.slice(-6).map(msg => ({
                role: msg.role === 'user' ? ('user' as const) : ('assistant' as const),
                content: msg.text,
              })),
              temperature: effectiveTemperature,
              topP: effectiveTopP,
              maxTokens: maxTokensLimit,
              documents: effectiveDocuments,
              googleSearchGrounding: ragMode === 'creative',
              allowExternalSource: ragMode === 'creative',
              taskCategory: effectiveCategory,
              stop: effectiveStopSequences,
              ragMode,
              onMeta: (meta) => {
                safeEnqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      meta: true,
                      model: meta.modelName,
                      modelId: meta.modelId,
                      provider: meta.provider,
                    })}\n\n`
                  )
                );
              },
              onDelta: (delta: string) => {
                accumulatedText += delta;
                // If the generation begins with "[OUT_OF_CONTEXT", buffer and suppress streaming raw tag to UI
                if (accumulatedText.trim().startsWith('[OUT_OF_CONTEXT')) {
                  return;
                }
                safeEnqueue(
                  encoder.encode(`data: ${JSON.stringify({ delta })}\n\n`)
                );
              },
            });

            if (!accumulatedText && streamResult.text) {
              accumulatedText = streamResult.text;
              if (!accumulatedText.trim().startsWith('[OUT_OF_CONTEXT')) {
                safeEnqueue(
                  encoder.encode(`data: ${JSON.stringify({ delta: accumulatedText })}\n\n`)
                );
              }
            }
            streamGroundingMetadata = streamResult.groundingMetadata || null;

            const isPedagogicalTask =
              question.toLowerCase().includes('câu hỏi') ||
              question.toLowerCase().includes('thảo luận') ||
              question.toLowerCase().includes('bài tập') ||
              question.toLowerCase().includes('ôn tập') ||
              question.toLowerCase().includes('soạn') ||
              question.toLowerCase().includes('trắc nghiệm') ||
              question.toLowerCase().includes('đề thi');

            const isOutOfContext =
              ragMode === 'strict' &&
              !isStudentProgress &&
              !isPedagogicalTask &&
              (accumulatedText.includes('[OUT_OF_CONTEXT]') || accumulatedText.includes('[MISSING_CONTEXT]'));
            if (isOutOfContext) {
              accumulatedText = outOfContextNotice;
              safeEnqueue(
                encoder.encode(`data: ${JSON.stringify({ delta: outOfContextNotice, replace: true })}\n\n`)
              );
            } else if (accumulatedText.includes('[OUT_OF_CONTEXT]')) {
              accumulatedText = accumulatedText.replace(/\[OUT_OF_CONTEXT\]/gi, '').trim();
            }

            if (!isOutOfContext && accumulatedText) {
              const stripped = stripCitationMarkers(stripFluff(accumulatedText));
              if (stripped !== accumulatedText) {
                accumulatedText = stripped;
                safeEnqueue(
                  encoder.encode(`data: ${JSON.stringify({ delta: accumulatedText, replace: true })}\n\n`)
                );
              }
            }

            if (accumulatedText && !isPersonal && !isOutOfContext && ragMode !== 'creative') {
              scheduleBackgroundCacheWrite({
                question,
                canonicalQuery: searchQuery,
                answer: accumulatedText,
                courseId: effectiveCourseId,
                embedding: sharedQueryEmbedding,
              });
            }

            const citedSources = isOutOfContext
              ? []
              : compileAllSources({
                  aiText: accumulatedText,
                  ragMode,
                  relevantChunks,
                  isParametricFallback: isParametricFallback && !isStudentProgress,
                  isStudentProgress,
                  groundingMetadata: streamGroundingMetadata,
                  course,
                  question,
                });

            const responseModelBase = streamResult.modelName || streamResult.modelId || 'AI Assistant';
            const responseModel = streamResult.keySource === 'byok'
              ? `${responseModelBase} (BYOK)`
              : responseModelBase;
            const responseProvider = streamResult.provider || 'auto';

            safeEnqueue(
              encoder.encode(`data: ${JSON.stringify({
                done: true,
                fullText: accumulatedText,
                sources: citedSources,
                model: responseModel,
                modelId: streamResult.modelId,
                provider: responseProvider,
                ragMode,
                isFallback: isParametricFallback,
                finishReason: streamResult.finishReason || 'stop',
              })}\n\n`)
            );
            safeEnqueue(encoder.encode('data: [DONE]\n\n'));
          } catch (streamErr) {
            console.error('Stream generation error in tutor:', streamErr);
            safeEnqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  error:
                    streamErr instanceof Error
                      ? streamErr.message
                      : 'Lỗi trong quá trình tạo phản hồi AI.',
                })}\n\n`
              )
            );
          } finally {
            streamClosed = true;
            if (controller.desiredSize !== null) {
              controller.close();
            }
          }
        },
      });

      return new Response(readableStream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    // 3. AI Execution via unified model registry (Non-streaming JSON fallback)
    let aiText = '';
    let responseModel = 'AI Assistant';
    let responseProvider = 'auto';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let groundingMetadata: any = null;
    let resultFinishReason = 'stop';

    try {
      const effectiveCategory = detectTaskCategory({
        system: systemInstruction,
        userPrompt,
        history: sanitizedHistory.slice(-6).map(msg => ({
          role: msg.role === 'user' ? ('user' as const) : ('assistant' as const),
          content: msg.text,
        })),
        documents: effectiveDocuments,
        taskCategory: answerStyle === 'concise' ? 'basic' : undefined,
      });

      const result = await generateText(model, {
        system: systemInstruction,
        userPrompt,
        // Chỉ truyền câu hỏi thật, không để ngữ cảnh RAG ép đổi ngôn ngữ.
        languageHint: question,
        userId: typeof userId === 'number' ? userId : undefined,
        strictModel,
        history: history.slice(-6).map(msg => ({
          role: msg.role === 'user' ? ('user' as const) : ('assistant' as const),
          content: msg.text,
        })),
        temperature: effectiveTemperature,
        topP: effectiveTopP,
        maxTokens: maxTokensLimit,
        documents: effectiveDocuments,
        googleSearchGrounding: ragMode === 'creative',
        allowExternalSource: ragMode === 'creative',
        taskCategory: effectiveCategory,
        stop: effectiveStopSequences,
        ragMode,
      });
      aiText = result.text;
      groundingMetadata = result.groundingMetadata || null;
      if (result.finishReason) resultFinishReason = result.finishReason;
      if (result.modelName) responseModel = result.modelName;
      if (result.keySource === 'byok') responseModel += ' (BYOK)';
      if (result.provider) responseProvider = result.provider;
    } catch (err) {
      // Strict mode: report the selected model's failure instead of masking it.
      if (strictModel) throw err;
      console.warn('AI generation failed:', err);
    }

    if (!aiText) {
      if (strictModel) {
        return NextResponse.json(
          { error: `Model ${model} không trả về nội dung. Hãy kiểm tra lại model hoặc chọn model khác.` },
          { status: 502 }
        );
      }
      return NextResponse.json({
        answer: `⚠️ **Không thể kết nối API AI**\n\nVui lòng kiểm tra lại API key trong file \`.dev.vars\` / \`.env.local\`.`,
        sources: [],
      });
    }

    const isPedagogicalTask =
      question.toLowerCase().includes('câu hỏi') ||
      question.toLowerCase().includes('thảo luận') ||
      question.toLowerCase().includes('bài tập') ||
      question.toLowerCase().includes('ôn tập') ||
      question.toLowerCase().includes('soạn') ||
      question.toLowerCase().includes('trắc nghiệm') ||
      question.toLowerCase().includes('đề thi');

    const isOutOfContext =
      ragMode === 'strict' &&
      !isStudentProgress &&
      !isPedagogicalTask &&
      (aiText.includes('[OUT_OF_CONTEXT]') || aiText.includes('[MISSING_CONTEXT]'));
    if (isOutOfContext) {
      aiText = outOfContextNotice;
    } else if (aiText.includes('[OUT_OF_CONTEXT]')) {
      aiText = aiText.replace(/\[OUT_OF_CONTEXT\]/gi, '').trim();
    }

    if (!isOutOfContext && aiText) {
      aiText = stripCitationMarkers(stripFluff(aiText));
    }

    if (!isPersonal && !isOutOfContext && !isParametricFallback && ragMode !== 'creative') {
      scheduleBackgroundCacheWrite({
        question,
        canonicalQuery: searchQuery,
        answer: aiText,
        courseId: effectiveCourseId,
        embedding: sharedQueryEmbedding,
      });
    }

    const citedSources = isOutOfContext
      ? []
      : compileAllSources({
          aiText,
          ragMode,
          relevantChunks,
          isParametricFallback: isParametricFallback && !isStudentProgress,
          isStudentProgress,
          groundingMetadata,
          course,
          question,
        });

    return NextResponse.json({
      answer: aiText,
      sources: citedSources,
      model: responseModel,
      provider: responseProvider,
      ragMode,
      isFallback: isParametricFallback,
      finishReason: resultFinishReason,
    });
  } catch (error) {
    console.error('Tutor Error:', error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : 'Lỗi kết nối tới Trợ lý AI.',
      },
      { status: 500 }
    );
  }
}

function compileAllSources({
  aiText,
  ragMode,
  relevantChunks = [],
  isParametricFallback = false,
  isStudentProgress = false,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  groundingMetadata = null,
  course = '',
  question = '',
}: {
  aiText: string;
  ragMode: RagMode;
  relevantChunks?: DocumentChunk[];
  isParametricFallback?: boolean;
  isStudentProgress?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  groundingMetadata?: any;
  course?: string;
  question?: string;
}): Array<CitationSource> {
  const sources: CitationSource[] = [];

  // 1. Add course document sources from retrieved chunks (Green pills) — skip in creative mode
  if (ragMode !== 'creative' && relevantChunks && relevantChunks.length > 0) {
    const seenDocs = new Set<string>();
    for (const chunk of relevantChunks) {
      const title = chunk.docTitle?.trim();
      if (title && !seenDocs.has(title.toLowerCase())) {
        seenDocs.add(title.toLowerCase());
        sources.push({
          name: title,
          type: 'course_material',
          isExternal: false,
          chapter: chunk.metadata?.chapter,
          score: chunk.similarityScore,
        });
      }
    }
  }

  // 2. Detect when Hybrid mode answered using outside-the-box knowledge (either no chunks or AI noted course docs lacked the specific topic)
  const usedExtendedKnowledgeInHybrid =
    ragMode === 'hybrid' &&
    (isParametricFallback ||
      relevantChunks.length === 0 ||
      /(?:tài\s*liệu|giáo\s*trình|bài\s*giảng)[^.?!\n]{0,60}(?:không|chưa)\s*(?:đề\s*cập|liệt\s*kê|nêu|có\s*thông\s*tin|nói\s*tới|nhắc\s*tới)/iu.test(
        aiText
      ));

  // Add fallback badge if parametric fallback / extended knowledge was used in hybrid mode (Orange warning pill)
  if (!isStudentProgress && usedExtendedKnowledgeInHybrid) {
    sources.push({
      name: 'Kiến thức tham khảo ngoài giáo trình',
      type: 'extended_knowledge',
      isExternal: true,
      isFallback: true,
    });
  }

  // 3. Extract external citations (web links, Google Search Grounding) (Blue pills) — skip in creative mode so we don't show source/verification badges
  if (ragMode !== 'creative') {
    const extractedExt = extractCitedSources(aiText, false, question, course, groundingMetadata);
    for (const ext of extractedExt) {
      if (!sources.some(s => s.url === ext.url || s.name === ext.name)) {
        sources.push({
          name: ext.name,
          type: 'external_web',
          isExternal: true,
          url: ext.url,
        });
      }
    }
  }

  return sources;
}

function extractCitedSources(
  aiText: string,
  allowExternalSource: boolean,
  question: string,
  course: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  groundingMetadata: any
): Array<{ name: string; isExternal: boolean; url: string }> {
  const isNotFoundResponse =
    aiText.toLowerCase().includes('không có trong tài liệu môn học được cung cấp') ||
    aiText.toLowerCase().includes('không có trong tài liệu được cung cấp') ||
    aiText.toLowerCase().includes('không thuộc phạm vi môn học');

  let citedSources: Array<{ name: string; isExternal: boolean; url: string }> = [];
  if (!isNotFoundResponse) {
    const seenUrls = new Set<string>();

    // 1. Extract exact grounded web pages from Google Search Grounding metadata
    if (allowExternalSource && groundingMetadata?.groundingChunks?.length) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const chunk of groundingMetadata.groundingChunks as any[]) {
        const uri = chunk?.web?.uri;
        let title = chunk?.web?.title || '';
        if (uri) {
          if (!title) {
            try {
              title = new URL(uri).hostname.replace(/^www\./, '');
            } catch {
              title = 'Trang kiểm chứng';
            }
          }
          const normUri = uri.trim().toLowerCase().replace(/\/+$/, '');
          if (!seenUrls.has(normUri) && citedSources.length < 6) {
            seenUrls.add(normUri);
            citedSources.push({
              name: title,
              isExternal: true,
              url: uri,
            });
          }
        }
      }
    }

    // 2. Extract markdown links explicitly provided in the AI text response
    const markdownLinkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = markdownLinkRegex.exec(aiText)) !== null) {
      const title = mdMatch[1].trim();
      const url = mdMatch[2].trim();
      const normUrl = url.toLowerCase().replace(/\/+$/, '');
      if (url && !seenUrls.has(normUrl) && citedSources.length < 8) {
        seenUrls.add(normUrl);
        citedSources.push({
          name: title || url,
          isExternal: true,
          url,
        });
      }
    }

    // 3. Extract bare/autolink URLs mentioned in the AI text
    const bareUrlRegex = /(?<!\()(https?:\/\/[^\s)\],`"<>]+)/g;
    let bareMatch: RegExpExecArray | null;
    while ((bareMatch = bareUrlRegex.exec(aiText)) !== null) {
      const url = bareMatch[1].trim();
      const normUrl = url.toLowerCase().replace(/\/+$/, '');
      if (url && !seenUrls.has(normUrl) && citedSources.length < 8) {
        seenUrls.add(normUrl);
        let host = url;
        try {
          host = new URL(url).hostname.replace(/^www\./, '');
        } catch {
          host = 'Nguồn liên kết';
        }
        citedSources.push({
          name: host,
          isExternal: true,
          url,
        });
      }
    }

    // 4. Fallback to direct query search if external mode is on but no sources were extracted
    if (allowExternalSource && citedSources.length === 0) {
      const cleanQ = question.replace(/[\r\n]+/g, ' ').trim();
      const searchTarget = cleanQ || course || 'Kiến thức chuyên ngành';
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchTarget)}`;
      const displayName = cleanQ
        ? `Kiểm chứng: ${cleanQ.length > 45 ? cleanQ.slice(0, 45) + '…' : cleanQ}`
        : 'Nguồn mở rộng thực tế & tra cứu Web';

      citedSources = [
        {
          name: displayName,
          isExternal: true,
          url: searchUrl,
        },
      ];
    }
  }

  return citedSources;
}
