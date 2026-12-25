// The admin server's API (scripts/admin/http.js), for the page.

// `code` says which failure it is: the server's own codes, or 'stopped' when
// nothing answers. `command` is one to run in a terminal.
export class ApiError extends Error {
  constructor(message, { code, command, cause } = {}) {
    super(message, { cause });
    this.name = 'ApiError';
    this.code = code;
    this.command = command;
  }
}

const STATUS_TIMEOUT_MS = 15_000;

const stopped = (cause) => new ApiError('The admin has stopped.', { code: 'stopped', cause });

const part = encodeURIComponent;

// Sent with every request, so that any script that can call the admin carries
// the marker the deploy refuses to publish. The server ignores it.
const MARKER = { 'X-App': 'photos-admin' };

export const createApi = (fetchImpl = (...args) => fetch(...args)) => {
  const request = async (method, path, options = {}) => {
    let response;
    let answer;
    try {
      response = await fetchImpl(path, { method, ...options, headers: { ...MARKER, ...options.headers } });
      answer = await response.json();
    } catch (error) {
      throw stopped(error);
    }
    if (!response.ok) throw new ApiError(answer.error, answer);
    return answer;
  };

  const send = (method, path, value) => request(method, path, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });

  // A suspended admin accepts requests and never answers them.
  const status = () => request('GET', '/api/status', { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });

  const stagePhoto = async ({ album, file, replace = false }) => {
    try {
      return await request('PUT', `/api/albums/${part(album)}/photos/${part(file.name)}${replace ? '?replace=1' : ''}`, { body: file });
    } catch (error) {
      if (error.code !== 'stopped') throw error;
      // A browser reports a file that it cannot read in the same way.
      await status();
      throw new ApiError(`"${file.name}" could not be read. Check that the disk it is on is connected, then add it again.`, { cause: error });
    }
  };

  return {
    state: () => request('GET', '/api/state'),
    status,
    previewName: (name) => request('GET', `/api/name?name=${part(name)}`),
    createAlbum: (name) => send('POST', '/api/albums', { name }),
    renameAlbum: (slug, name) => send('PATCH', `/api/albums/${part(slug)}`, { name }),
    finishRename: () => request('POST', '/api/rename/finish'),
    deleteAlbum: (slug) => request('DELETE', `/api/albums/${part(slug)}`),
    stagePhoto,
    startUpload: ({ album, ids }) => send('POST', `/api/albums/${part(album)}/uploads`, { ids }),
    discardUploads: (ids) => send('DELETE', '/api/uploads', { ids }),
    startOriginals: () => request('POST', '/api/originals'),
    publish: () => request('POST', '/api/publish'),
    setFavorite: (key, favorite) => send('POST', '/api/favorite', { key, favorite }),
    setCover: (key) => send('POST', '/api/cover', { key }),
    deletePhoto: (key) => send('DELETE', '/api/photo', { key }),
  };
};
