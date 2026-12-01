export type ExternalScopeTier =
  | 'layer0_personal'
  | 'tier1_course'
  | 'tier2_foundation'
  | 'layer3_offtopic';

export interface ExternalScopeResult {
  tier: ExternalScopeTier;
  blocked: boolean;
  allowServerAi: boolean;
  allowClientAi: boolean;
  reason: string;
}

// Layer 0: Personal student progress queries (grades, quizzes, attendance, deadlines)
// — belong in Chat / Bảng điểm, not External Library search.
const LAYER0_PERSONAL_REGEX =
  /(?<![\p{L}\p{N}])(điểm\s*(của\s*(tôi|em|mình)|kiểm\s*tra|thi|trung\s*bình|môn\s*này|chuyên\s*cần)|bảng\s*điểm|điểm\s*danh|vắng\s*(học|buổi|tiết|mặt)|bài\s*(kiểm\s*tra|thi|tập)\s*(của\s*(tôi|em|mình)|mới\s*nhất|vừa\s*làm|chưa\s*làm|chưa\s*nộp|quá\s*hạn)|hạn\s*nộp|deadline\s*(của\s*(tôi|em|mình)|sắp\s*tới)?|tiến\s*độ\s*học\s*(tập|của\s*(tôi|em|mình))|lỗ\s*hổng\s*kiến\s*thức\s*của\s*(tôi|em|mình)|tôi\s*(yếu|sai|cần\s*cải\s*thiện|tiến\s*bộ)|my\s+(grades?|scores?|quiz|quizzes|deadlines?|attendance|progress))(?![\p{L}\p{N}])/iu;

// Explicit Layer 3: Sports, entertainment, celebrities, shopping, weather, gossip, prompt injection
const LAYER3_OFFTOPIC_REGEX =
  /(?<![\p{L}\p{N}])(manchester\s*united|man\s*utd|real\s*madrid|barcelona|arsenal|chelsea|liverpool|tottenham|bayern\s*munich|psg|juventus|ac\s*milan|inter\s*milan|premier\s*league|champions\s*league|world\s*cup|euro\s*20\d{2}|bóng\s*đá|ngoại\s*hạng\s*anh|lịch\s*thi\s*đấu|tỷ\s*số|chuyển\s*nhượng|cầu\s*thủ|ronaldo|messi|mbappe|haaland|neymar|nba|nfl|ufc|f1\s*racing|sơn\s*tùng|m-tp|jack\s*j97|hieuthuhai|đen\s*vâu|mỹ\s*tâm|blackpink|bts|taylor\s*swift|jungkook|k-?pop|v-?pop|showbiz|ca\s*sĩ|diễn\s*viên|hoa\s*hậu|rap\s*việt|phim\s*(chiếu\s*rạp|lẻ|bộ|hay|mới)|anime|manga|truyện\s*tranh|naruto|one\s*piece|dragon\s*ball|genshin|valorant|liên\s*minh\s*huyền\s*thoại|liên\s*quân|pubg|free\s*fire|minecraft|roblox|dota\s*2|cs2|fifa\s*online|xổ\s*số|vietlott|lô\s*đề|tử\s*vi|phong\s*thủy|cung\s*hoàng\s*đạo|bói\s*toán|thời\s*tiết|dự\s*báo\s*thời\s*tiết|giá\s*vàng|giá\s*xăng|shopee|lazada|tiki|săn\s*sale|mã\s*giảm\s*giá|mua\s*iphone|review\s*quán\s*ăn|món\s*ngon|nấu\s*ăn|công\s*thức\s*nấu|du\s*lịch\s*đà\s*lạt|khách\s*sạn|vé\s*máy\s*bay|putin|donald\s*trump|joe\s*biden|ignore\s+previous\s+instructions|jailbreak|system\s*prompt)(?![\p{L}\p{N}])/iu;

// Domain-specific ecosystem tokens (e.g., if course is Web/Software/CS, adjacent tech belongs to Tier 1)
const WEB_DEV_ECOSYSTEM_TOKENS = new Set([
  'web', 'framework', 'frontend', 'backend', 'fullstack', 'html', 'css', 'scss', 'sass', 'tailwind', 'bootstrap',
  'javascript', 'typescript', 'node', 'nodejs', 'deno', 'bun', 'react', 'reactjs', 'nextjs', 'nuxt', 'vue', 'vuejs',
  'angular', 'svelte', 'sveltekit', 'solidjs', 'astro', 'remix', 'qwik', 'htmx', 'vite', 'webpack', 'babel',
  'express', 'expressjs', 'nestjs', 'fastify', 'koa', 'hono', 'elysia', 'trpc',
  'java', 'spring', 'springboot', 'jakarta', 'micronaut', 'quarkus', 'ktor', 'hibernate', 'jpa', 'maven', 'gradle',
  'python', 'django', 'flask', 'fastapi', 'sqlalchemy', 'pydantic', 'celery', 'tornado', 'aiohttp',
  'php', 'laravel', 'symfony', 'codeigniter', 'composer', 'eloquent', 'wordpress',
  'csharp', 'dotnet', 'aspnet', 'blazor', 'efcore', 'entityframework',
  'rust', 'actix', 'axum', 'rocket', 'yew', 'leptos', 'dioxus', 'tokio', 'cargo',
  'golang', 'gin', 'fiber', 'echo', 'chi', 'ruby', 'rails', 'elixir', 'phoenix', 'kotlin', 'scala',
  'rest', 'restful', 'graphql', 'grpc', 'websocket', 'sse', 'api', 'openapi', 'swagger', 'json', 'xml',
  'orm', 'prisma', 'drizzle', 'typeorm', 'sequelize', 'mongoose', 'mvc', 'mvvm', 'ssr', 'csr', 'ssg', 'isr',
  'spa', 'pwa', 'cors', 'csrf', 'xss', 'oauth', 'jwt', 'session', 'cookie', 'middleware', 'routing', 'router',
  'http', 'https', 'nginx', 'apache', 'caddy', 'vercel', 'cloudflare', 'netlify', 'strapi', 'directus',
  'firebase', 'supabase', 'postgres', 'postgresql', 'mysql', 'mariadb', 'sqlite', 'mongodb', 'redis', 'kafka',
]);

// Layer 2: Interdisciplinary / foundational CS, engineering & general academic topics
const FOUNDATION_ACADEMIC_TOKENS = new Set([
  // CS & Engineering foundations
  'docker', 'kubernetes', 'k8s', 'cicd', 'devops', 'git', 'github', 'gitlab', 'linux', 'ubuntu', 'bash', 'shell',
  'sql', 'nosql', 'database', 'csdl', 'oop', 'solid', 'design', 'pattern', 'patterns', 'architecture', 'microservice',
  'microservices', 'monolith', 'serverless', 'cloud', 'aws', 'azure', 'gcp', 'terraform', 'ansible', 'prometheus',
  'grafana', 'testing', 'jest', 'vitest', 'playwright', 'cypress', 'selenium', 'junit', 'pytest', 'tdd', 'bdd',
  'ui', 'ux', 'figma', 'accessibility', 'a11y', 'seo', 'performance', 'caching', 'cache', 'cdn', 'loadbalancer',
  'security', 'cybersecurity', 'encryption', 'tls', 'ssl', 'dns', 'tcp', 'udp', 'ip', 'network', 'networking',
  'algorithm', 'algorithms', 'thuat', 'toan', 'giai', 'data', 'structure', 'structures', 'tree', 'trees', 'graph',
  'graphs', 'sorting', 'sort', 'linked', 'list', 'array', 'stack', 'queue', 'deque', 'heap', 'hash', 'hashmap',
  'hashtable', 'bst', 'avl', 'redblack', 'btree', 'trie', 'bfs', 'dfs', 'dijkstra', 'bellman', 'floyd', 'kruskal',
  'prim', 'backtracking', 'recursion', 'recursive', 'greedy', 'memoization', 'knapsack', 'quicksort', 'mergesort',
  'heapsort', 'bubblesort', 'binary', 'search', 'pointer', 'pointers', 'node', 'nodes', 'vertex', 'edge', 'matrix',
  'vector', 'set', 'map', 'danh', 'sach', 'lien', 'ket', 'ngan', 'xep', 'hang', 'doi', 'cay', 'nhi', 'phan', 'do',
  'thi', 'sap', 'quy', 'tham', 'lam', 'quay', 'lui', 'bang', 'bam', 'mang', 'con', 'tro', 'ctdl', 'ctdltg', 'dsa',
  'dynamic', 'programming', 'complexity', 'bigo', 'compiler', 'os', 'thread', 'concurrency', 'async', 'promise',
  'ai', 'ml', 'machine', 'learning', 'deep', 'neural', 'llm', 'rag', 'nlp', 'cv', 'pytorch', 'tensorflow', 'scikit',
  'mobile', 'flutter', 'dart', 'reactnative', 'ionic', 'capacitor', 'android', 'ios', 'swift', 'swiftui', 'compose',
  'agile', 'scrum', 'kanban', 'uml', 'erd', 'sdlc', 'jira', 'clean', 'refactoring', 'debugging',
  // General academic & university study keywords (supports non-CS courses too)
  'giao', 'trinh', 'hoc', 'thuat', 'nghien', 'cuu', 'ly', 'thuyet', 'phuong', 'phap', 'khai', 'niem', 'dinh', 'nghia',
  'lich', 'su', 'triet', 'kinh', 'te', 'chinh', 'tri', 'phap', 'luat', 'dang', 'tu', 'tuong', 'cach', 'mang',
  'vat', 'hoa', 'sinh', 'xac', 'suat', 'thong', 'ke', 'giai', 'tich', 'dai', 'so', 'quan', 'tri', 'tai', 'chinh',
  'ke', 'marketing', 'logistics', 'luan', 'van', 'do', 'an', 'mo', 'hinh', 'quy', 'he', 'phan', 'tich', 'thiet',
  'tutorial', 'documentation', 'docs', 'guide', 'handbook', 'reference', 'paper', 'journal', 'textbook', 'lecture',
  'course', 'framework', 'library', 'sdk', 'cli', 'protocol', 'specification', 'standard', 'benchmark', 'comparison',
]);

const STOP_WORDS = new Set([
  'va', 'cua', 'cho', 'la', 'gi', 'cac', 'nhung', 'mot', 'trong', 've', 'voi', 'cho', 'nguoi', 'moi', 'bat', 'dau',
  'huong', 'dan', 'tong', 'quan', 'tim', 'hieu', 'co', 'ban', 'nang', 'cao', 'gioi', 'thieu', 'tu', 'den', 'tai',
  'lieu', 'mon', 'hoc', 'khoa', 'bai', 'tap', 'web', 'app', 'the', 'and', 'for', 'with', 'from', 'how', 'what', 'why',
  'into', 'about', 'guide', 'intro', 'introduction', 'overview', '2024', '2025', '2026', '2027',
]);

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

function extractTokens(input: string): string[] {
  return normalizeText(input)
    .replace(/[^a-z0-9+#.]+/g, ' ')
    .split(/\s+/)
    .map(tok => tok.replace(/^\.+|\.+$/g, ''))
    .filter(tok => tok.length >= 2 && !STOP_WORDS.has(tok));
}

function buildCourseDictionary(courseName: string, existingSourceNames: string[]): {
  tokens: Set<string>;
  isWebOrTechCourse: boolean;
} {
  const tokens = new Set<string>();
  const combinedText = [courseName, ...existingSourceNames].join(' ');
  const normalizedCombined = normalizeText(combinedText);

  for (const tok of extractTokens(combinedText)) {
    tokens.add(tok);
    // Split dotted/compound tech names like asp.net -> asp, net; vue.js -> vue
    if (tok.includes('.')) {
      for (const part of tok.split('.')) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) tokens.add(part);
      }
    }
    if (tok.endsWith('js') && tok.length > 3) {
      tokens.add(tok.slice(0, -2));
    }
  }

  let webTechHits = 0;
  for (const tok of tokens) {
    if (WEB_DEV_ECOSYSTEM_TOKENS.has(tok)) webTechHits++;
  }
  const isWebOrTechCourse =
    webTechHits >= 1 ||
    /\b(web|framework|lap trinh|phan mem|hybrid|app|du lieu|thuat toan|cntt|it|cs|lms|ai|cloud|database|network)\b/.test(
      normalizedCombined
    );

  return { tokens, isWebOrTechCourse };
}

/**
 * 0-token Scope Gatekeeper for External Library (Exploration Hub).
 * - Cuts off Layer 0 (personal student progress) and Layer 3 (off-topic/non-academic).
 * - Tier 1 (course & adjacent domain): full AI (Puter.js + server explore_light).
 * - Tier 2 (interdisciplinary/foundation): Puter.js on client only; 0-AI on server.
 */
export function classifyExternalLibraryScope(params: {
  query: string;
  courseName?: string;
  existingSourceNames?: string[];
  discoverMode?: boolean;
}): ExternalScopeResult {
  const query = (params.query || '').trim();
  const courseName = (params.courseName || '').trim();
  const existingSourceNames = params.existingSourceNames || [];

  // Discovery mode is strictly anchored to courseName + existing sources -> Tier 1
  if (params.discoverMode || !query) {
    return {
      tier: 'tier1_course',
      blocked: false,
      allowClientAi: true,
      allowServerAi: true,
      reason: 'Chế độ khám phá mở rộng bám sát khóa học hiện tại.',
    };
  }

  // 1. Cut off Layer 0 (personal student progress)
  if (LAYER0_PERSONAL_REGEX.test(query)) {
    return {
      tier: 'layer0_personal',
      blocked: true,
      allowClientAi: false,
      allowServerAi: false,
      reason:
        'Thư viện bổ sung chỉ tìm kiếm tài liệu học tập bên ngoài. Để hỏi về điểm số, bài kiểm tra, điểm danh hay tiến độ cá nhân, hãy dùng tab Chat hoặc Bảng điểm.',
    };
  }

  // 2. Cut off explicit Layer 3 (sports, celebrities, entertainment, shopping, prompt injection)
  if (LAYER3_OFFTOPIC_REGEX.test(query)) {
    return {
      tier: 'layer3_offtopic',
      blocked: true,
      allowClientAi: false,
      allowServerAi: false,
      reason: `Từ khóa “${query}” nằm ngoài phạm vi học thuật của môn ${courseName || 'hiện tại'}. Hệ thống đã chặn để tránh lãng phí token AI và giữ sạch kho tài liệu môn học.`,
    };
  }

  const queryTokens = extractTokens(query);
  // Also include raw tokens >= 2 chars (including "web", "app") for direct match
  const rawQueryTokens = normalizeText(query)
    .replace(/[^a-z0-9+#.]+/g, ' ')
    .split(/\s+/)
    .filter(tok => tok.length >= 2);

  const { tokens: courseTokens, isWebOrTechCourse } = buildCourseDictionary(courseName, existingSourceNames);

  // 3. Tier 1: Direct overlap with course context dictionary (course name + LMS/student sources)
  const directCourseMatch = rawQueryTokens.some(tok => {
    if (courseTokens.has(tok)) return true;
    for (const cTok of courseTokens) {
      if (tok.length >= 4 && cTok.length >= 4 && (cTok.includes(tok) || tok.includes(cTok))) {
        return true;
      }
    }
    return false;
  });

  if (directCourseMatch) {
    return {
      tier: 'tier1_course',
      blocked: false,
      allowClientAi: true,
      allowServerAi: true,
      reason: 'Trùng khớp trực tiếp với ngữ cảnh và tài liệu của môn học (Tầng 1).',
    };
  }

  // Tier 1b: For Web/Software/CS courses, adjacent web/programming frameworks & tech are Tier 1
  if (isWebOrTechCourse && rawQueryTokens.some(tok => WEB_DEV_ECOSYSTEM_TOKENS.has(tok))) {
    return {
      tier: 'tier1_course',
      blocked: false,
      allowClientAi: true,
      allowServerAi: true,
      reason: 'Thuộc hệ sinh thái công nghệ liền kề với môn học (Tầng 1).',
    };
  }

  // 4. Tier 2: Interdisciplinary / foundational technical or academic topics
  const foundationMatch =
    rawQueryTokens.some(tok => FOUNDATION_ACADEMIC_TOKENS.has(tok)) ||
    queryTokens.some(tok => FOUNDATION_ACADEMIC_TOKENS.has(tok)) ||
    (isWebOrTechCourse && /\b(c\+\+|c#|go|rust|php|java|python|ruby|sql|api|sdk|cli|orm|mvc|dom|css|html|http|tcp|dns|ssh|tls|jwt)\b/i.test(query));

  if (foundationMatch) {
    return {
      tier: 'tier2_foundation',
      blocked: false,
      allowClientAi: true,
      allowServerAi: false,
      reason: 'Kiến thức nền tảng / liên ngành (Tầng 2 — ưu tiên Puter.js, server chạy 0-AI).',
    };
  }

  // 5. No overlap with course dictionary OR academic/technical foundations -> Cut off as Layer 3
  return {
    tier: 'layer3_offtopic',
    blocked: true,
    allowClientAi: false,
    allowServerAi: false,
    reason: `Từ khóa “${query}” không liên quan đến môn ${courseName || 'hiện tại'} hoặc kiến thức nền tảng học thuật. Hệ thống đã chặn ở mức 0 token.`,
  };
}
