import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';

vi.mock('axios', () => ({
  default: {
    create: vi.fn().mockReturnThis(),
    interceptors: {
      request: { use: vi.fn(), eject: vi.fn() },
      response: { use: vi.fn(), eject: vi.fn() },
    },
    post: vi.fn(),
    get: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

import {
  getDocuments,
  uploadDocument,
  retryDocument,
  deleteDocument,
  askQuestionStream,
  getSessions,
  getSessionDetail,
  deleteSessionById,
  toggleSessionBookmark,
  renameSession,
  getBookmarks,
  getSessionBookmarks,
  createBookmark,
  deleteBookmark,
  subscribeIngestJob,
  getMyPrompt,
  getMyPromptList,
  saveMyPrompt,
  activateMyPrompt,
  resetMyPrompt,
  deleteMyPromptVersion,
  submitAnswerFeedback,
  getSessionFeedback,
  deleteAnswerFeedback,
  getDocumentChunks,
} from './ai';

const mockAxios = axios as unknown as {
  post: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  patch: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

describe('AI Service API (Gateway 경유)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('getDocuments should fetch list of documents via gateway', async () => {
    const mockDocs = [
      { id: '1', fileName: 'test1.txt', status: 'processed', chunkCount: 5, createdAt: '2026-06-18T00:00:00.000Z' },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockDocs });

    const result = await getDocuments();
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/knowledge/documents');
    expect(result).toEqual(mockDocs);
  });

  it('getDocuments should preserve optional errorMessage when document ingestion failed', async () => {
    const mockDocs = [
      {
        id: 'fail-1',
        fileName: 'bad-prompt.pdf',
        status: 'failed',
        chunkCount: 0,
        createdAt: '2026-09-02T00:00:00.000Z',
        errorMessage: '인제스트 차단: 시스템 프롬프트 유출 시도 감지',
      },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockDocs });

    const result = await getDocuments();
    expect(result[0].errorMessage).toBe('인제스트 차단: 시스템 프롬프트 유출 시도 감지');
  });

  it('QA: getDocuments should handle null or undefined errorMessage in response safely', async () => {
    const mockDocs = [
      {
        id: 'doc-legacy',
        fileName: 'legacy.pdf',
        status: 'failed',
        chunkCount: 0,
        createdAt: '2026-09-02T00:00:00.000Z',
        errorMessage: null,
      },
      {
        id: 'doc-processed',
        fileName: 'processed.pdf',
        status: 'processed',
        chunkCount: 10,
        createdAt: '2026-09-02T00:00:00.000Z',
      },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockDocs });

    const result = await getDocuments();
    expect(result).toHaveLength(2);
    expect(result[0].errorMessage).toBeNull();
    expect(result[1].errorMessage).toBeUndefined();
  });

  it('uploadDocument should upload a file via multipart/form-data to the knowledge job endpoint', async () => {
    const mockResponse = { jobId: 'job-1' };
    mockAxios.post.mockResolvedValueOnce({ data: mockResponse });

    const file = new File(['hello world'], 'upload.txt', { type: 'text/plain' });
    const result = await uploadDocument(file);

    expect(mockAxios.post).toHaveBeenCalledWith('/ai/knowledge/jobs', expect.any(FormData), {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    expect(result).toEqual(mockResponse);
  });

  it('retryDocument should call retry endpoint via gateway with documentId', async () => {
    const mockDoc = {
      id: 'doc-retry-1',
      fileName: 'retry-doc.pdf',
      status: 'processed',
      chunkCount: 3,
      createdAt: '2026-10-31T00:00:00.000Z',
    };
    mockAxios.post.mockResolvedValueOnce({ data: mockDoc });

    const result = await retryDocument('doc-retry-1');
    expect(mockAxios.post).toHaveBeenCalledWith('/ai/knowledge/documents/doc-retry-1/retry');
    expect(result).toEqual(mockDoc);
  });

  it('deleteDocument should delete a document by id via gateway', async () => {
    mockAxios.delete.mockResolvedValueOnce({ data: undefined });

    await deleteDocument('doc-123');
    expect(mockAxios.delete).toHaveBeenCalledWith('/ai/knowledge/documents/doc-123');
  });

  it('getSessions should fetch sessions via gateway with search and bookmarked params', async () => {
    const mockSessions = [
      {
        sessionId: 's1',
        title: 'hi',
        snippet: '최근 질문 미리보기...',
        isBookmarked: true,
        updatedAt: '2026-06-18T00:00:00.000Z',
      },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockSessions });

    const result = await getSessions('user-1', 1, 20, '환불', true);
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/rag/sessions', {
      params: { userId: 'user-1', page: 1, limit: 20, q: '환불', bookmarked: true },
    });
    expect(result).toEqual(mockSessions);
  });

  it('toggleSessionBookmark should call PATCH /ai/rag/sessions/:sessionId/bookmark', async () => {
    mockAxios.patch = vi.fn().mockResolvedValueOnce({ data: { sessionId: 's1', bookmarked: true } });

    const result = await toggleSessionBookmark('s1', true);
    expect(mockAxios.patch).toHaveBeenCalledWith('/ai/rag/sessions/s1/bookmark', { bookmarked: true });
    expect(result).toEqual({ sessionId: 's1', bookmarked: true });
  });

  it('renameSession should call PATCH /ai/rag/sessions/:sessionId/title with title body and return SessionOut', async () => {
    const updatedSession = {
      sessionId: 's1',
      title: '새로운 세션 제목',
      snippet: '미리보기',
      isBookmarked: false,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    mockAxios.patch = vi.fn().mockResolvedValueOnce({ data: updatedSession });

    const result = await renameSession('s1', '새로운 세션 제목');
    expect(mockAxios.patch).toHaveBeenCalledWith('/ai/rag/sessions/s1/title', { title: '새로운 세션 제목' });
    expect(result).toEqual(updatedSession);
  });

  it('getBookmarks should call GET /ai/rag/bookmarks with query params', async () => {
    const mockBookmarks = [
      {
        id: 'bm-1',
        sessionId: 's1',
        turnIndex: 1,
        title: '세션 제목',
        content: '보관된 답변 본문',
        note: '중요한 답변',
        createdAt: '2026-09-08T00:00:00Z',
      },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockBookmarks });

    const result = await getBookmarks(1, 20, '보관');
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/rag/bookmarks', {
      params: { page: 1, limit: 20, q: '보관' },
    });
    expect(result).toEqual(mockBookmarks);
  });

  it('getSessionBookmarks should call GET /ai/rag/bookmarks/session/:sessionId', async () => {
    const mockSessionBookmarks = [
      {
        id: 'bm-1',
        sessionId: 's1',
        turnIndex: 1,
        title: '세션 제목',
        content: '보관된 답변 본문',
        note: '중요한 답변',
        createdAt: '2026-09-08T00:00:00Z',
      },
    ];
    mockAxios.get.mockResolvedValueOnce({ data: mockSessionBookmarks });

    const result = await getSessionBookmarks('s1');
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/rag/bookmarks/session/s1');
    expect(result).toEqual(mockSessionBookmarks);
  });

  it('createBookmark should call POST /ai/rag/bookmarks', async () => {
    const created = { id: 'bm-2', sessionId: 's1', turnIndex: 1 };
    mockAxios.post.mockResolvedValueOnce({ data: created });

    const result = await createBookmark({ sessionId: 's1', turnIndex: 1, note: '메모' });
    expect(mockAxios.post).toHaveBeenCalledWith('/ai/rag/bookmarks', {
      sessionId: 's1',
      turnIndex: 1,
      note: '메모',
    });
    expect(result).toEqual(created);
  });

  it('deleteBookmark should call DELETE /ai/rag/bookmarks/:bookmarkId', async () => {
    mockAxios.delete.mockResolvedValueOnce({ data: undefined });

    await deleteBookmark('bm-1');
    expect(mockAxios.delete).toHaveBeenCalledWith('/ai/rag/bookmarks/bm-1');
  });

  it('getSessionDetail should fetch a session by id via gateway', async () => {
    const mockDetail = {
      sessionId: 's1',
      title: 'hi',
      turns: [
        {
          role: 'user' as const,
          content: '질문',
          createdAt: '2026-08-25T01:00:00Z',
        },
        {
          role: 'assistant' as const,
          content: '답변',
          createdAt: '2026-08-25T01:00:01Z',
          confidence: 0.9,
          missing: ['정보1'],
          sources: [
            { fileName: 'doc.pdf', chunkIndex: 0, documentId: 'd1', snippet: '스니펫' },
          ],
        },
      ],
      createdAt: 'x',
      updatedAt: 'x',
    };
    mockAxios.get.mockResolvedValueOnce({ data: mockDetail });

    const result = await getSessionDetail('s1');
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/rag/sessions/s1');
    expect(result).toEqual(mockDetail);
  });

  it('getSessionDetail should return turns with isCancelled field when session has cancelled turn', async () => {
    const mockDetailWithCancelled = {
      sessionId: 's-cancelled',
      title: '중단된 대화',
      turns: [
        {
          role: 'user' as const,
          content: '질문',
          createdAt: '2026-10-29T00:00:00Z',
        },
        {
          role: 'assistant' as const,
          content: '답변 생성이 중단되었습니다.',
          createdAt: '2026-10-29T00:00:01Z',
          isCancelled: true,
        },
      ],
      createdAt: '2026-10-29T00:00:00Z',
      updatedAt: '2026-10-29T00:00:01Z',
    };
    mockAxios.get.mockResolvedValueOnce({ data: mockDetailWithCancelled });

    const result = await getSessionDetail('s-cancelled');
    expect(mockAxios.get).toHaveBeenCalledWith('/ai/rag/sessions/s-cancelled');
    expect(result?.turns[1].isCancelled).toBe(true);
  });

  it('deleteSessionById should delete a session via gateway', async () => {
    mockAxios.delete.mockResolvedValueOnce({ data: undefined });

    await deleteSessionById('s1');
    expect(mockAxios.delete).toHaveBeenCalledWith('/ai/rag/sessions/s1');
  });

  it('subscribeIngestJob should connect to SSE stream and invoke onDone when done event is received', async () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":"processing"}\n\n',
      'id: 2\ndata: {"type":"done","data":{"documentId":"doc-1"}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: stream,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    const unsubscribe = subscribeIngestJob('job-ingest-1', { onDone, onError });

    expect(fetchSpy).toHaveBeenCalledWith('http://localhost:3000/ai/jobs/job-ingest-1/stream', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer jwt-token',
        Accept: 'text/event-stream',
      },
      signal: expect.any(AbortSignal),
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(typeof unsubscribe).toBe('function');
  });

  it('subscribeIngestJob should invoke onProgress when progress event is received', async () => {
    const onDone = vi.fn();
    const onError = vi.fn();
    const onProgress = vi.fn();

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":{"step":"extract","progress":25}}\n\n',
      'id: 2\ndata: {"type":"done","data":{"documentId":"doc-1"}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: stream,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    subscribeIngestJob('job-ingest-progress', { onDone, onError, onProgress });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onProgress).toHaveBeenCalledWith({ step: 'extract', progress: 25 });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('subscribeIngestJob should invoke onError when error event is received with object payload', async () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    const mockChunks = [
      'id: 1\ndata: {"type":"error","data":{"error":"파싱 실패"}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: stream,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    subscribeIngestJob('job-ingest-err', { onDone, onError });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('파싱 실패');
  });

  it('subscribeIngestJob should invoke onError when error event is received with string payload', async () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    const mockChunks = [
      'id: 1\ndata: {"type":"error","data":"인제스트 실패"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: stream,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    subscribeIngestJob('job-ingest-err-str', { onDone, onError });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('인제스트 실패');
  });

  it('subscribeIngestJob unsubscribe should abort fetch stream', async () => {
    const onDone = vi.fn();
    const onError = vi.fn();

    const stream = new ReadableStream({
      start() {},
    });

    let abortSignal: AbortSignal | undefined;
    const fetchSpy = vi.fn().mockImplementation((_url, options) => {
      abortSignal = options?.signal;
      return Promise.resolve({
        ok: true,
        body: stream,
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    const unsubscribe = subscribeIngestJob('job-cancel', { onDone, onError });
    unsubscribe();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(abortSignal?.aborted).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('askQuestionStream should create a job then subscribe to the SSE stream and call callbacks', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-42' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"token","data":"Hello"}\n\n',
      'id: 2\ndata: {"type":"token","data":" world"}\n\n',
      'id: 3\ndata: {"type":"done"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    const mockResponse = {
      ok: true,
      body: stream,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    };

    const fetchSpy = vi.fn().mockResolvedValue(mockResponse);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);

    expect(mockAxios.post).toHaveBeenCalledWith('/ai/rag/jobs', {
      question: 'Test question',
      idempotencyKey: expect.any(String),
    });
    expect(fetchSpy).toHaveBeenCalledWith('http://localhost:3000/ai/jobs/job-42/stream', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer jwt-token',
        Accept: 'text/event-stream',
      },
      signal: expect.any(AbortSignal),
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenNthCalledWith(1, 'Hello');
    expect(onMessage).toHaveBeenNthCalledWith(2, ' world');
    expect(onDone).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('askQuestionStream should call onError when the job stream emits an error event', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-err' } });

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('id: 1\ndata: {"type":"error","data":"boom"}\n\n'),
        );
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(new Error('boom'));
  });

  it('askQuestionStream should call onProgress when progress events are received', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onProgress = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-progress' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":{"iteration":1,"phase":"searching","confidence":0,"missing":[]}}\n\n',
      'id: 2\ndata: {"type":"progress","data":"{\\"iteration\\":1,\\"phase\\":\\"generating\\",\\"confidence\\":0.8,\\"missing\\":[\\"누락정보\\"]}"}\n\n',
      'id: 3\ndata: {"type":"token","data":"응답 내용"}\n\n',
      'id: 4\ndata: {"type":"done"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream(
      'Test question',
      onMessage,
      onDone,
      onError,
      null,
      [],
      undefined,
      null,
      undefined,
      onProgress,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenNthCalledWith(1, {
      iteration: 1,
      phase: 'searching',
      confidence: 0,
      missing: [],
    });
    expect(onProgress).toHaveBeenNthCalledWith(2, {
      iteration: 1,
      phase: 'generating',
      confidence: 0.8,
      missing: ['누락정보'],
    });
    expect(onMessage).toHaveBeenCalledWith('응답 내용');
    expect(onDone).toHaveBeenCalled();
  });

  it('askQuestionStream should ignore progress event if onProgress is not provided', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-progress-ignored' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":{"iteration":1,"phase":"searching","confidence":0,"missing":[]}}\n\n',
      'id: 2\ndata: {"type":"token","data":"응답 내용"}\n\n',
      'id: 3\ndata: {"type":"done"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onMessage).toHaveBeenCalledWith('응답 내용');
    expect(onDone).toHaveBeenCalled();
  });

  it('askQuestionStream should call onSources when sources events are received with snippet', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onSources = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-sources' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"sources","data":[{"fileName":"sample.pdf","chunkIndex":0,"documentId":"doc-1","snippet":"마스킹된 본문 요약..."}]}\n\n',
      'id: 2\ndata: {"type":"token","data":"응답"}\n\n',
      'id: 3\ndata: {"type":"done"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream(
      'Test question',
      onMessage,
      onDone,
      onError,
      null,
      [],
      onSources,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onSources).toHaveBeenCalledWith([
      {
        fileName: 'sample.pdf',
        chunkIndex: 0,
        documentId: 'doc-1',
        snippet: '마스킹된 본문 요약...',
      },
    ]);
    expect(onMessage).toHaveBeenCalledWith('응답');
    expect(onDone).toHaveBeenCalled();
  });

  it('askQuestionStream should pass final metadata to onDone when done event contains data', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-done-meta' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"token","data":"응답 완료"}\n\n',
      'id: 2\ndata: {"type":"done","data":{"confidence":0.85,"missing":["추가 설명"],"iterations":2}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.85,
      missing: ['추가 설명'],
      iterations: 2,
    });
  });

  it('askQuestionStream should pass isBudgetExhausted in onDone when done event contains isBudgetExhausted (SPEC-116)', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-budget-exhausted' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"token","data":"예산 소진된 미완성 답변"}\n\n',
      'id: 2\ndata: {"type":"done","data":{"confidence":0.0,"missing":[],"isBudgetExhausted":true}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('예산 초과 질문', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.0,
      missing: [],
      isBudgetExhausted: true,
    });
  });

  it('QA (SPEC-116): askQuestionStream should parse stringified JSON containing isBudgetExhausted and handle false properly', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-budget-stringified' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"done","data":"{\\"confidence\\":0.0,\\"missing\\":[],\\"isBudgetExhausted\\":true}"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('문자열화된 done 이벤트', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.0,
      missing: [],
      isBudgetExhausted: true,
    });
  });

  it('askQuestionStream should parse stringified JSON in done event data and pass to onDone', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-done-meta-str' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"done","data":"{\\"confidence\\":0.9,\\"missing\\":[],\\"iterations\\":3}"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.9,
      missing: [],
      iterations: 3,
    });
  });

  it('askQuestionStream should pass undefined to onDone when done event has no data or legacy response', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-done-empty' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"done"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream('Test question', onMessage, onDone, onError);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onDone).toHaveBeenCalledWith(undefined);
  });

  it('askQuestionStream should return a cancel function that aborts fetch and calls DELETE /ai/jobs/:jobId', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-to-cancel' } });
    mockAxios.delete.mockResolvedValueOnce({ data: { success: true } });

    const stream = new ReadableStream({
      start() {},
    });

    let abortSignal: AbortSignal | undefined;
    const fetchSpy = vi.fn().mockImplementation((_url, options) => {
      abortSignal = options?.signal;
      return Promise.resolve({
        ok: true,
        body: stream,
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    const handle = askQuestionStream('Question to cancel', onMessage, onDone, onError);

    // wait until fetch has been initiated
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(handle).toBeDefined();
    expect(typeof handle.cancel).toBe('function');

    await handle.cancel!();

    expect(abortSignal?.aborted).toBe(true);
    expect(mockAxios.delete).toHaveBeenCalledWith('/ai/jobs/job-to-cancel');
  });

  it('askQuestionStream cancel before job resolution should abort without crashing', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    let resolveJob: (val: unknown) => void;
    mockAxios.post.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveJob = resolve;
      }),
    );
    mockAxios.delete.mockResolvedValueOnce({ data: { success: true } });

    const handle = askQuestionStream('Early cancel', onMessage, onDone, onError);

    const cancelPromise = handle.cancel!();
    resolveJob!({ data: { jobId: 'job-late' } });
    await cancelPromise;

    expect(mockAxios.delete).toHaveBeenCalledWith('/ai/jobs/job-late');
  });

  it('askQuestionStream reconnects with Last-Event-ID when the stream drops mid-way', async () => {
    vi.useFakeTimers();
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-reconnect' } });

    const firstStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('id: 1\ndata: {"type":"token","data":"Hel"}\n\n'));
      },
      pull(controller) {
        // 첫 청크가 소비된 뒤 호출됨 — 이 시점에 연결이 끊긴 상황을 흉내낸다.
        controller.error(new Error('network drop'));
      },
    });

    const secondStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('id: 2\ndata: {"type":"token","data":"lo"}\n\n'));
        controller.enqueue(new TextEncoder().encode('id: 3\ndata: {"type":"done"}\n\n'));
        controller.close();
      },
    });

    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, body: firstStream, headers: new Headers() })
      .mockResolvedValueOnce({ ok: true, body: secondStream, headers: new Headers() });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    const promise = askQuestionStream('Test question', onMessage, onDone, onError);
    await vi.advanceTimersByTimeAsync(2000);
    await promise;

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondCallHeaders = fetchSpy.mock.calls[1][1].headers as Record<string, string>;
    expect(secondCallHeaders['Last-Event-ID']).toBe('1');
    expect(onMessage).toHaveBeenNthCalledWith(1, 'Hel');
    expect(onMessage).toHaveBeenNthCalledWith(2, 'lo');
    expect(onDone).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('askQuestionStream should pass nextQuery in onProgress and refinedQueries in onDone (SPEC-088)', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onProgress = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-refined-queries' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":{"iteration":2,"phase":"refining","nextQuery":"보완 검색어 키워드"}}\n\n',
      'id: 2\ndata: {"type":"token","data":"보완 답변입니다."}\n\n',
      'id: 3\ndata: {"type":"done","data":{"confidence":0.92,"iterations":2,"refinedQueries":["보완 검색어 키워드"]}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream(
      '에이전틱 질의',
      onMessage,
      onDone,
      onError,
      null,
      undefined,
      undefined,
      null,
      undefined,
      onProgress,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onProgress).toHaveBeenCalledWith({
      iteration: 2,
      phase: 'refining',
      nextQuery: '보완 검색어 키워드',
    });
    expect(onMessage).toHaveBeenCalledWith('보완 답변입니다.');
    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.92,
      iterations: 2,
      refinedQueries: ['보완 검색어 키워드'],
    });
  });

  it('askQuestionStream should pass rewrittenQuery in onDone and in onProgress (SPEC-117)', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onProgress = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-rewritten-query' } });

    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":{"iteration":1,"phase":"searching","nextQuery":"산업안전보건법 적용 대상","rewrittenQuery":"산업안전보건법 적용 대상"}}\n\n',
      'id: 2\ndata: {"type":"token","data":"산업안전보건법 적용 대상에 관한 답변입니다."}\n\n',
      'id: 3\ndata: {"type":"done","data":{"confidence":0.88,"iterations":1,"rewrittenQuery":"산업안전보건법 적용 대상"}}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream(
      '그 법률의 적용 대상은 누구인가요?',
      onMessage,
      onDone,
      onError,
      null,
      undefined,
      undefined,
      null,
      undefined,
      onProgress,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onProgress).toHaveBeenCalledWith({
      iteration: 1,
      phase: 'searching',
      nextQuery: '산업안전보건법 적용 대상',
      rewrittenQuery: '산업안전보건법 적용 대상',
    });
    expect(onMessage).toHaveBeenCalledWith('산업안전보건법 적용 대상에 관한 답변입니다.');
    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.88,
      iterations: 1,
      rewrittenQuery: '산업안전보건법 적용 대상',
    });
  });

  it('QA (SPEC-117): askQuestionStream should parse stringified JSON containing rewrittenQuery in done and progress events', async () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    const onProgress = vi.fn();

    mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-rewritten-query-stringified' } });

    // stringified JSON payload in event.data field
    const mockChunks = [
      'id: 1\ndata: {"type":"progress","data":"{\\"iteration\\":1,\\"phase\\":\\"searching\\",\\"nextQuery\\":\\"중대재해처벌법 판례\\",\\"rewrittenQuery\\":\\"중대재해처벌법 판례\\"}"}\n\n',
      'id: 2\ndata: {"type":"done","data":"{\\"confidence\\":0.92,\\"rewrittenQuery\\":\\"중대재해처벌법 판례\\"}"}\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        mockChunks.forEach((chunk) => {
          controller.enqueue(new TextEncoder().encode(chunk));
        });
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
    );
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

    await askQuestionStream(
      '그 사건의 판례는 어떻게 되나요?',
      onMessage,
      onDone,
      onError,
      null,
      undefined,
      undefined,
      null,
      undefined,
      onProgress,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onProgress).toHaveBeenCalledWith({
      iteration: 1,
      phase: 'searching',
      nextQuery: '중대재해처벌법 판례',
      rewrittenQuery: '중대재해처벌법 판례',
    });
    expect(onDone).toHaveBeenCalledWith({
      confidence: 0.92,
      rewrittenQuery: '중대재해처벌법 판례',
    });
  });

  describe('askQuestionStream error detail extraction (SPEC-091)', () => {
    it('should extract message from JSON string in SSE error event', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-err-json' } });

      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              'id: 1\ndata: {"type":"error","data":"{\\"message\\":\\"요청이 보안 정책에 의해 차단되었습니다.\\"}"}\n\n',
            ),
          );
          controller.close();
        },
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
      );
      vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

      await askQuestionStream('위험한 질문', onMessage, onDone, onError);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '요청이 보안 정책에 의해 차단되었습니다.',
        }),
      );
    });

    it('should extract error field from JSON object in SSE error event', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-err-obj' } });

      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              'id: 1\ndata: {"type":"error","data":{"error":"토큰 사용량이 초과되었습니다."}}\n\n',
            ),
          );
          controller.close();
        },
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
      );
      vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

      await askQuestionStream('질문', onMessage, onDone, onError);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '토큰 사용량이 초과되었습니다.',
        }),
      );
    });

    it('should fallback to default error message when SSE error event data is empty', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-err-empty' } });

      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('id: 1\ndata: {"type":"error","data":""}\n\n'),
          );
          controller.close();
        },
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
      );
      vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

      await askQuestionStream('질문', onMessage, onDone, onError);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '답변 수신 도중 에러가 발생했습니다.',
        }),
      );
    });

    it('should extract plain text string when SSE error event data is a non-JSON string', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      mockAxios.post.mockResolvedValueOnce({ data: { jobId: 'job-err-plain' } });

      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('id: 1\ndata: {"type":"error","data":"서버 내부 오류가 발생했습니다."}\n\n'),
          );
          controller.close();
        },
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, body: stream, headers: new Headers() }),
      );
      vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValue('jwt-token') });

      await askQuestionStream('질문', onMessage, onDone, onError);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '서버 내부 오류가 발생했습니다.',
        }),
      );
    });

    it('should extract response.data.message when Axios POST /ai/rag/jobs fails', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      const axiosError = {
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            message: '질문 내용이 유효하지 않습니다.',
          },
        },
        message: 'Request failed with status code 400',
      };
      mockAxios.post.mockRejectedValueOnce(axiosError);

      await askQuestionStream('잘못된 질문', onMessage, onDone, onError);

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '질문 내용이 유효하지 않습니다.',
        }),
      );
    });

    it('should extract response.data.error when Axios POST /ai/rag/jobs fails with error field', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      const axiosError = {
        isAxiosError: true,
        response: {
          status: 403,
          data: {
            error: '접근 권한이 없습니다.',
          },
        },
        message: 'Request failed with status code 403',
      };
      mockAxios.post.mockRejectedValueOnce(axiosError);

      await askQuestionStream('권한 없는 질문', onMessage, onDone, onError);

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '접근 권한이 없습니다.',
        }),
      );
    });

    it('should fallback to axios message when response.data has empty or whitespace message', async () => {
      const onMessage = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();

      const axiosError = {
        isAxiosError: true,
        response: {
          status: 500,
          data: {
            message: '   ',
          },
        },
        message: 'Request failed with status code 500',
      };
      mockAxios.post.mockRejectedValueOnce(axiosError);

      await askQuestionStream('질문', onMessage, onDone, onError);

      expect(onError).toHaveBeenCalledWith(axiosError);
    });
  });

  describe('Personal Prompt Management API (SPEC-026)', () => {
    it('getMyPromptList should fetch prompt list via GET /ai/my-prompt/list', async () => {
      const mockList = [
        { id: '1', name: 'rag-qa-system', version: 2, content: '프롬프트 2', isActive: true, userId: 'user-1', createdAt: '2026-09-03' },
        { id: '2', name: 'rag-qa-system', version: 1, content: '프롬프트 1', isActive: false, userId: 'user-1', createdAt: '2026-09-02' },
      ];
      mockAxios.get.mockResolvedValueOnce({ data: mockList });

      const result = await getMyPromptList();
      expect(mockAxios.get).toHaveBeenCalledWith('/ai/my-prompt/list');
      expect(result).toEqual(mockList);
    });

    it('saveMyPrompt should send content and activate option via POST /ai/my-prompt', async () => {
      const mockCreated = {
        id: '1',
        name: 'rag-qa-system',
        version: 1,
        content: '새 프롬프트',
        isActive: true,
        userId: 'user-1',
        createdAt: '2026-09-03',
      };
      mockAxios.post.mockResolvedValueOnce({ data: mockCreated });

      const result = await saveMyPrompt('새 프롬프트', true);
      expect(mockAxios.post).toHaveBeenCalledWith('/ai/my-prompt', { content: '새 프롬프트', activate: true });
      expect(result).toEqual(mockCreated);
    });

    it('activateMyPrompt should activate a specific version via PATCH /ai/my-prompt/:version/activate', async () => {
      const mockActivated = {
        id: '1',
        name: 'rag-qa-system',
        version: 3,
        content: '프롬프트 3',
        isActive: true,
        userId: 'user-1',
        createdAt: '2026-09-03',
      };
      mockAxios.patch = vi.fn().mockResolvedValueOnce({ data: mockActivated });

      const result = await activateMyPrompt(3);
      expect(mockAxios.patch).toHaveBeenCalledWith('/ai/my-prompt/3/activate');
      expect(result).toEqual(mockActivated);
    });

    it('getMyPrompt should fetch active prompt via GET /ai/my-prompt', async () => {
      const mockPrompt = {
        id: '1',
        name: 'rag-qa-system',
        version: 1,
        content: '기본 프롬프트',
        isActive: true,
        userId: null,
        createdAt: '2026-09-03',
      };
      mockAxios.get.mockResolvedValueOnce({ data: mockPrompt });

      const result = await getMyPrompt();
      expect(mockAxios.get).toHaveBeenCalledWith('/ai/my-prompt');
      expect(result).toEqual(mockPrompt);
    });

    it('resetMyPrompt should reset active prompt via DELETE /ai/my-prompt', async () => {
      mockAxios.delete.mockResolvedValueOnce({ data: undefined });

      await resetMyPrompt();
      expect(mockAxios.delete).toHaveBeenCalledWith('/ai/my-prompt');
    });

    it('deleteMyPromptVersion should delete a specific version via DELETE /ai/my-prompt/:version', async () => {
      mockAxios.delete.mockResolvedValueOnce({ data: undefined });

      await deleteMyPromptVersion(2);
      expect(mockAxios.delete).toHaveBeenCalledWith('/ai/my-prompt/2');
    });

    it('submitAnswerFeedback should post feedback to /ai/feedback', async () => {
      const mockFeedback = {
        sessionId: 's-1',
        turnIndex: 1,
        accuracy: 5,
        helpfulness: 4,
        comment: '좋습니다',
        createdAt: '2026-10-15T00:00:00Z',
        updatedAt: '2026-10-15T00:00:00Z',
      };
      mockAxios.post.mockResolvedValueOnce({ data: mockFeedback });

      const result = await submitAnswerFeedback({
        sessionId: 's-1',
        turnIndex: 1,
        accuracy: 5,
        helpfulness: 4,
        comment: '좋습니다',
      });
      expect(mockAxios.post).toHaveBeenCalledWith('/ai/feedback', {
        sessionId: 's-1',
        turnIndex: 1,
        accuracy: 5,
        helpfulness: 4,
        comment: '좋습니다',
      });
      expect(result).toEqual(mockFeedback);
    });

    it('getSessionFeedback should get feedbacks from /ai/feedback with sessionId param', async () => {
      const mockFeedbacks = [
        {
          sessionId: 's-1',
          turnIndex: 1,
          accuracy: 5,
          helpfulness: 4,
          comment: '좋습니다',
          createdAt: '2026-10-15T00:00:00Z',
          updatedAt: '2026-10-15T00:00:00Z',
        },
      ];
      mockAxios.get.mockResolvedValueOnce({ data: mockFeedbacks });

      const result = await getSessionFeedback('s-1');
      expect(mockAxios.get).toHaveBeenCalledWith('/ai/feedback', {
        params: { sessionId: 's-1' },
      });
      expect(result).toEqual(mockFeedbacks);
    });

    it('deleteAnswerFeedback should delete feedback via DELETE /ai/feedback with sessionId and turnIndex params (SPEC-068)', async () => {
      mockAxios.delete.mockResolvedValueOnce({ data: undefined });

      await deleteAnswerFeedback('s-1', 1);
      expect(mockAxios.delete).toHaveBeenCalledWith('/ai/feedback', {
        params: { sessionId: 's-1', turnIndex: 1 },
      });
    });

    it('deleteAnswerFeedback should reject when gateway returns 404/400 error (SPEC-068)', async () => {
      const error = new Error('Request failed with status code 404');
      mockAxios.delete.mockRejectedValueOnce(error);

      await expect(deleteAnswerFeedback('invalid-session', 99)).rejects.toThrow('Request failed with status code 404');
      expect(mockAxios.delete).toHaveBeenCalledWith('/ai/feedback', {
        params: { sessionId: 'invalid-session', turnIndex: 99 },
      });
    });

    describe('getDocumentChunks (SPEC-083)', () => {
      it('should fetch document chunks from /ai/knowledge/documents/:id/chunks', async () => {
        const mockChunks = [
          { chunkIndex: 0, text: '첫 번째 청크 본문' },
          { chunkIndex: 1, text: '두 번째 청크 본문' },
        ];
        mockAxios.get.mockResolvedValueOnce({ data: mockChunks });

        const result = await getDocumentChunks('doc-123');
        expect(mockAxios.get).toHaveBeenCalledWith('/ai/knowledge/documents/doc-123/chunks');
        expect(result).toEqual(mockChunks);
      });

      it('should propagate error when chunk retrieval fails', async () => {
        mockAxios.get.mockRejectedValueOnce(new Error('Network error'));

        await expect(getDocumentChunks('doc-err')).rejects.toThrow('Network error');
      });
    });
  });
});


