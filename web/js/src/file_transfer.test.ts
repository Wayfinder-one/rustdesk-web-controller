import { FileTransferSession, DownloadSink, UploadSource } from './file_transfer';
import { Message } from './message';
import { LocalFile, TransferRequest, WritableWriter } from './types';

interface RecordedEvent {
  name: string;
  [key: string]: unknown;
}

function makeEvents(): {
  events: RecordedEvent[];
  sink: { emit(name: string, payload: Record<string, unknown>): void };
} {
  const events: RecordedEvent[] = [];
  return {
    events,
    sink: {
      emit(name, payload) {
        events.push({ ...payload, name });
      },
    },
  };
}

function makeFiles(options: {
  messages?: Message[];
  sink?: DownloadSink;
  resolveUpload?: (request: TransferRequest) => Promise<UploadSource>;
} = {}) {
  const messages = options.messages ?? [];
  const recorded = makeEvents();
  const files = new FileTransferSession({
    send: async (message) => {
      messages.push(message);
    },
    events: recorded.sink,
    sink: options.sink,
    resolveUpload: options.resolveUpload,
  });
  return { files, messages, events: recorded.events };
}

function localFile(
  name: string,
  relativePath: string,
  chunks: Uint8Array[],
  modifiedTime?: number
): LocalFile {
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  return {
    name,
    relativePath,
    size,
    modifiedTime,
    stream: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test('read_remote_dir sends FileAction and returns Dart-compatible file_dir event', () => {
  const { files, messages, events } = makeFiles();
  files.readRemoteDir('/tmp', true);
  expect(messages[messages.length - 1].file_action?.read_dir).toMatchObject({
    path: '/tmp',
    include_hidden: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 0,
          path: '/tmp',
          entries: [
            { entry_type: 4, name: 'a.txt', size: 12 },
            { entry_type: 0, name: 'sub', size: 0 },
          ],
        },
      },
    })
  );
  const event = events[events.length - 1];
  expect(event).toMatchObject({ name: 'file_dir', is_local: 'false' });
  const value = JSON.parse(String(event.value));
  expect(value.path).toBe('/tmp');
  expect(value.entries).toHaveLength(2);
  expect(value.entries[0]).toMatchObject({ name: 'a.txt', entry_type: 4, size: 12 });
});

test('permission and stale job errors reach only their own job', () => {
  const { files, events } = makeFiles();
  files.handleMessage(
    Message.fromPartial({
      file_response: { error: { id: 17, error: 'Permission denied', file_num: 3 } },
    })
  );
  expect(events[events.length - 1]).toMatchObject({
    name: 'job_error',
    id: '17',
    file_num: '3',
    err: 'Permission denied',
  });
  expect(files.isActive).toBe(true);
});

test('create, rename, remove and recursive remove actions validate arguments', () => {
  const { files, messages } = makeFiles();
  files.createDir(1, '/tmp/new');
  expect(messages[0].file_action?.create).toMatchObject({ id: 1, path: '/tmp/new' });
  files.renameFile(2, '/tmp/a', 'b');
  expect(messages[1].file_action?.rename).toMatchObject({
    id: 2,
    path: '/tmp/a',
    new_name: 'b',
  });
  files.removeFile(3, '/tmp/a', 0);
  expect(messages[2].file_action?.remove_file).toMatchObject({ id: 3, file_num: 0 });
  files.readDirToRemoveRecursive(4, '/tmp/dir', true);
  expect(messages[3].file_action?.all_files).toMatchObject({
    id: 4,
    path: '/tmp/dir',
    include_hidden: true,
  });
  files.removeAllEmptyDirs(5, '/tmp/empty');
  expect(messages[4].file_action?.remove_dir).toMatchObject({
    id: 5,
    path: '/tmp/empty',
    recursive: true,
  });
  files.readRemoteEmptyDirsRecursive('/tmp/dir', false);
  expect(messages[5].file_action?.read_empty_dirs).toMatchObject({
    path: '/tmp/dir',
    include_hidden: false,
  });
  expect(() => files.createDir(-1, '/tmp')).toThrow('invalid job id');
  expect(() => files.createDir(1, '')).toThrow('invalid path');
  expect(() => files.removeFile(1, '/tmp/a', -1)).toThrow('invalid file number');
  expect(() => files.renameFile(1, '/tmp/a', '../escape')).toThrow('invalid file name');
});

test('empty_dirs responses keep the Dart JSON event shape', () => {
  const { files, events } = makeFiles();
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        empty_dirs: {
          path: '/tmp/dir',
          empty_dirs: [{ id: 0, path: '/tmp/dir/empty', entries: [] }],
        },
      },
    })
  );
  expect(events[0]).toMatchObject({ name: 'empty_dirs', is_local: 'false' });
  const value = JSON.parse(String(events[0].value));
  expect(value.path).toBe('/tmp/dir');
  expect(value.empty_dirs[0].path).toBe('/tmp/dir/empty');
});

test('upload sends receive + digest, waits for confirmation, then streams blocks and done', async () => {
  const source = localFile('a.txt', 'a.txt', [new Uint8Array([1, 2, 3, 4, 5])]);
  const { files, messages, events } = makeFiles({
    resolveUpload: async () => ({ files: [source], isDirectory: false }),
  });
  await files.sendFiles({ id: 1, to: '/remote/a.txt', fileNum: 0, isRemote: false });
  expect(messages[0].file_action?.receive).toMatchObject({
    id: 1,
    path: '/remote/a.txt',
    file_num: 0,
    total_size: 5,
  });
  expect(messages[0].file_action?.receive?.files[0]).toMatchObject({
    entry_type: 4,
    name: '',
    size: 5,
  });
  expect(messages[1].file_response?.digest).toMatchObject({
    id: 1,
    file_num: 0,
    file_size: 5,
    is_upload: false,
  });
  expect(messages.filter((message) => message.file_response?.block)).toHaveLength(0);
  files.handleMessage(
    Message.fromPartial({ file_action: { send_confirm: { id: 1, file_num: 0, offset_blk: 0 } } })
  );
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  const blocks = messages.filter((message) => message.file_response?.block);
  expect(blocks).toHaveLength(1);
  expect(blocks[0].file_response?.block?.data).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  expect(blocks[0].file_response?.block?.file_num).toBe(0);
  expect(messages[messages.length - 1].file_response?.done).toMatchObject({
    id: 1,
    file_num: 1,
  });
  expect(events.find((event) => event.name === 'job_progress')).toMatchObject({
    id: '1',
    file_num: '0',
  });
  expect(events[events.length - 1]).toMatchObject({ name: 'job_done', id: '1' });
});

test('upload override confirmation remembers the decision and skip sends no blocks', async () => {
  const source = localFile('a.txt', 'a.txt', [new Uint8Array([1, 2])]);
  const { files, messages, events } = makeFiles({
    resolveUpload: async () => ({ files: [source], isDirectory: false }),
  });
  await files.sendFiles({ id: 2, to: '/remote/a.txt', isRemote: false });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: {
          id: 2,
          file_num: 0,
          is_upload: true,
          is_identical: true,
          file_size: 2,
          last_modified: 0,
        },
      },
    })
  );
  await waitFor(() => events.some((event) => event.name === 'override_file_confirm'));
  const confirm = events.find((event) => event.name === 'override_file_confirm')!;
  expect(confirm).toMatchObject({
    id: '2',
    file_num: '0',
    is_upload: 'true',
    is_identical: 'true',
  });
  await files.confirmOverrideFile(2, 0, false, true, true);
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  const confirmMessage = messages.find((message) => message.file_action?.send_confirm);
  expect(confirmMessage?.file_action?.send_confirm).toMatchObject({
    id: 2,
    file_num: 0,
    skip: true,
  });
  expect(messages.filter((message) => message.file_response?.block)).toHaveLength(0);
});

test('a digest with no active upload still emits override_file_confirm with Dart ids', () => {
  const { files, events } = makeFiles();
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: { id: 23, file_num: 0, is_upload: true, is_identical: false },
      },
    })
  );
  expect(events[events.length - 1]).toMatchObject({
    name: 'override_file_confirm',
    id: '23',
    file_num: '0',
    is_identical: 'false',
  });
});

test('download opens a streaming writer before confirming and writes blocks in order', async () => {
  const writes: Uint8Array[] = [];
  const writer: WritableWriter = {
    write: jest.fn(async (chunk: Uint8Array) => {
      writes.push(chunk);
    }),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {}),
  };
  const open = jest.fn(async () => writer);
  const { files, messages, events } = makeFiles({ sink: { open } });
  await files.sendFiles({
    id: 5,
    path: '/remote/dir',
    to: '/local/dir',
    fileNum: 0,
    isRemote: true,
  });
  expect(messages[0].file_action?.send).toMatchObject({
    id: 5,
    path: '/remote/dir',
    file_num: 0,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 5,
          path: '/remote/dir',
          entries: [{ entry_type: 4, name: 'sub/a.txt', size: 3 }],
        },
      },
    })
  );
  expect(events[events.length - 1]).toMatchObject({ name: 'file_dir' });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: { id: 5, file_num: 0, is_upload: false, file_size: 3, last_modified: 0 },
      },
    })
  );
  await waitFor(() => messages.some((message) => message.file_action?.send_confirm));
  expect(open).toHaveBeenCalledWith({
    id: 5,
    fileNum: 0,
    relativePath: 'dir/sub/a.txt',
    totalBytes: 3,
  });
  expect(messages[messages.length - 1].file_action?.send_confirm).toMatchObject({
    id: 5,
    file_num: 0,
    offset_blk: 0,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: { block: { id: 5, file_num: 0, data: new Uint8Array([7, 8, 9]) } },
    })
  );
  await waitFor(() => writes.length === 1);
  expect(writes[0]).toEqual(new Uint8Array([7, 8, 9]));
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 5, file_num: 1 } } })
  );
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  expect(writer.close).toHaveBeenCalledTimes(1);
  expect(events[events.length - 1]).toMatchObject({ name: 'job_done', id: '5' });
});

test('cancel aborts writer and sends cancel exactly once', async () => {
  const writer: WritableWriter = {
    write: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {}),
  };
  const { files, messages } = makeFiles({ sink: { open: jest.fn(async () => writer) } });
  await files.sendFiles({
    id: 9,
    path: '/remote/a.txt',
    to: '/local/a.txt',
    isRemote: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: { dir: { id: 9, path: '/remote/a.txt', entries: [] } },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: { id: 9, file_num: 0, is_upload: false, file_size: 1 },
      },
    })
  );
  await waitFor(() => messages.some((message) => message.file_action?.send_confirm));
  await files.cancelJob(9);
  await files.cancelJob(9);
  expect(writer.abort).toHaveBeenCalledTimes(1);
  const cancels = messages.filter((message) => message.file_action?.cancel?.id === 9);
  expect(cancels).toHaveLength(1);
});

test('folder upload emits send_emptry_dirs prefixed by the top-level folder and propagates mtime', async () => {
  const source = localFile('a.txt', 'a.txt', [new Uint8Array([1, 2])], 1700000000);
  const { files, messages, events } = makeFiles({
    resolveUpload: async () => ({
      files: [source],
      isDirectory: true,
      emptyDirs: ['empty', 'nested/empty'],
    }),
  });
  await files.sendFiles({
    id: 30,
    path: 'folder',
    to: '/remote/parent/folder',
    fileNum: 0,
    isRemote: false,
  });
  const emptyDirsEvent = events.find((event) => event.name === 'send_emptry_dirs');
  expect(emptyDirsEvent).toBeTruthy();
  expect(JSON.parse(String(emptyDirsEvent!.dirs))).toEqual([
    'folder/empty',
    'folder/nested/empty',
  ]);
  expect(messages[0].file_action?.receive?.files[0]).toMatchObject({
    name: 'a.txt',
    modified_time: 1700000000,
  });
  expect(messages[1].file_response?.digest).toMatchObject({
    file_num: 0,
    last_modified: 1700000000,
  });
});

test('an empty selected folder is still reported as an empty directory to create', async () => {
  const { files, messages, events } = makeFiles({
    resolveUpload: async () => ({ files: [], isDirectory: true, emptyDirs: [] }),
  });
  await files.sendFiles({
    id: 31,
    path: 'empty-folder',
    to: '/remote/parent/empty-folder',
    fileNum: 0,
    isRemote: false,
  });
  expect(JSON.parse(String(events.find((e) => e.name === 'send_emptry_dirs')!.dirs))).toEqual([
    'empty-folder',
  ]);
  expect(messages[0].file_action?.receive?.files).toEqual([]);
  await waitFor(() => events.some((event) => event.name === 'job_done'));
});

test('download done waits for queued async writes before closing the writer and reporting completion', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes: Uint8Array[] = [];
  const writer: WritableWriter = {
    write: jest.fn(async (chunk: Uint8Array) => {
      await gate;
      writes.push(chunk);
    }),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {}),
  };
  const abortJob = jest.fn(async () => {});
  const { files, messages, events } = makeFiles({
    sink: { open: jest.fn(async () => writer), abortJob },
  });
  await files.sendFiles({
    id: 8,
    path: '/remote/a.txt',
    to: '/local/a.txt',
    fileNum: 0,
    isRemote: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 8,
          path: '/remote/a.txt',
          entries: [{ entry_type: 4, name: '', size: 6, modified_time: 0 }],
        },
      },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: { id: 8, file_num: 0, is_upload: false, file_size: 6, last_modified: 0 },
      },
    })
  );
  await waitFor(() => messages.some((message) => message.file_action?.send_confirm));
  files.handleMessage(
    Message.fromPartial({
      file_response: { block: { id: 8, file_num: 0, data: new Uint8Array([1, 2, 3]) } },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: { block: { id: 8, file_num: 0, data: new Uint8Array([4, 5, 6]) } },
    })
  );
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 8, file_num: 1 } } })
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(writer.close).not.toHaveBeenCalled();
  expect(events.some((event) => event.name === 'job_done')).toBe(false);
  release();
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  expect(writes).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]);
  expect(writer.close).toHaveBeenCalledTimes(1);
  expect(writer.abort).not.toHaveBeenCalled();
  expect(abortJob).toHaveBeenCalledWith(8);
});

test('remote echo of the upload FileResponse.done does not emit a second job_done', async () => {
  const source = localFile('a.txt', 'a.txt', [new Uint8Array([1])]);
  const { files, messages, events } = makeFiles({
    resolveUpload: async () => ({ files: [source], isDirectory: false }),
  });
  await files.sendFiles({ id: 12, to: '/remote/a.txt', isRemote: false });
  files.handleMessage(
    Message.fromPartial({
      file_action: { send_confirm: { id: 12, file_num: 0, offset_blk: 0 } },
    })
  );
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  const doneMessages = messages.filter((message) => message.file_response?.done);
  expect(doneMessages).toHaveLength(1);
  // Server CM echoes FileTransferDone after receiving the final done frame.
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 12, file_num: 1 } } })
  );
  expect(events.filter((event) => event.name === 'job_done')).toHaveLength(1);
});

test('download asks for a destination from the click before sending the remote request', async () => {
  let resolvePick!: () => void;
  const pendingPick = new Promise<void>((resolve) => {
    resolvePick = resolve;
  });
  const prepareDownload = jest.fn(() => pendingPick);
  const writer: WritableWriter = {
    write: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {}),
  };
  const { files, messages } = makeFiles({
    sink: { prepareDownload, open: jest.fn(async () => writer) },
  });
  const sending = files.sendFiles({
    id: 41,
    path: '/remote/a.txt',
    to: 'a.txt',
    fileNum: 0,
    isRemote: true,
  });
  expect(prepareDownload).toHaveBeenCalledWith(41);
  expect(messages).toHaveLength(0);
  resolvePick();
  await sending;
  expect(messages[0].file_action?.send).toMatchObject({ id: 41, path: '/remote/a.txt' });
});

test('a cancelled destination picker reports job_error and sends no transfer request', async () => {
  const prepareDownload = jest.fn(async () => {
    throw Object.assign(new Error('user cancelled destination picker'), { name: 'AbortError' });
  });
  const { files, messages, events } = makeFiles({
    sink: { prepareDownload, open: jest.fn() },
  });
  await files.sendFiles({
    id: 42,
    path: '/remote/a.txt',
    to: 'a.txt',
    fileNum: 0,
    isRemote: true,
  });
  expect(messages).toHaveLength(0);
  expect(events[events.length - 1]).toMatchObject({
    name: 'job_error',
    id: '42',
    err: 'user cancelled destination picker',
  });
});

test('download skip leaves an existing destination untouched and reports the real local path', async () => {
  const open = jest.fn();
  const stat = jest.fn(async () => ({ size: 3, lastModified: 1700000000000 }));
  const { files, messages, events } = makeFiles({
    sink: { prepareDownload: jest.fn(async () => {}), stat, open },
  });
  await files.sendFiles({
    id: 7,
    path: '/remote/a.txt',
    to: '/local/a.txt',
    fileNum: 0,
    isRemote: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 7,
          path: '/remote/a.txt',
          entries: [{ entry_type: 4, name: '', size: 3, modified_time: 1700000000 }],
        },
      },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: {
          id: 7,
          file_num: 0,
          is_upload: false,
          file_size: 3,
          last_modified: 1700000000,
        },
      },
    })
  );
  await waitFor(() => events.some((event) => event.name === 'override_file_confirm'));
  expect(open).not.toHaveBeenCalled();
  expect(messages.some((message) => message.file_action?.send_confirm)).toBe(false);
  expect(events.find((event) => event.name === 'override_file_confirm')).toMatchObject({
    id: '7',
    file_num: '0',
    read_path: '/local/a.txt',
    is_upload: 'false',
    is_identical: 'true',
  });
  await files.confirmOverrideFile(7, 0, false, false, false);
  await waitFor(() => messages.some((message) => message.file_action?.send_confirm));
  expect(messages.find((message) => message.file_action?.send_confirm)?.file_action?.send_confirm)
    .toMatchObject({ id: 7, file_num: 0, skip: true });
  expect(open).not.toHaveBeenCalled();
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 7, file_num: 1 } } })
  );
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  expect(events.some((event) => event.name === 'job_error')).toBe(false);
});

test('download overwrite opens the writer only after confirmation and remembers the decision', async () => {
  const writer: WritableWriter = {
    write: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {}),
  };
  const open = jest.fn(async (_job: any) => writer);
  const stat = jest.fn(async () => ({ size: 3, lastModified: 1700000000000 }));
  const { files, messages, events } = makeFiles({
    sink: { prepareDownload: jest.fn(async () => {}), stat, open },
  });
  await files.sendFiles({
    id: 8,
    path: '/remote/folder',
    to: '/local/folder',
    fileNum: 0,
    isRemote: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 8,
          path: '/remote/folder',
          entries: [
            { entry_type: 4, name: 'a.txt', size: 3, modified_time: 1700000000 },
            { entry_type: 4, name: 'b.txt', size: 3, modified_time: 1700000000 },
          ],
        },
      },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: {
          id: 8,
          file_num: 0,
          is_upload: false,
          file_size: 3,
          last_modified: 1700000000,
        },
      },
    })
  );
  await waitFor(() => events.some((event) => event.name === 'override_file_confirm'));
  expect(open).not.toHaveBeenCalled();
  expect(events.find((event) => event.name === 'override_file_confirm')).toMatchObject({
    read_path: 'folder/a.txt',
    is_upload: 'false',
    is_identical: 'true',
  });
  await files.confirmOverrideFile(8, 0, true, true, false);
  await waitFor(() => open.mock.calls.length === 1);
  expect(open).toHaveBeenCalledWith({
    id: 8,
    fileNum: 0,
    relativePath: 'folder/a.txt',
    totalBytes: 3,
  });
  expect(
    messages.find((message) => message.file_action?.send_confirm)?.file_action?.send_confirm
  ).toMatchObject({ id: 8, file_num: 0, offset_blk: 0 });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: {
          id: 8,
          file_num: 1,
          is_upload: false,
          file_size: 3,
          last_modified: 1700000000,
        },
      },
    })
  );
  await waitFor(() => open.mock.calls.length === 2);
  // Remembered overwrite needs no second dialog.
  expect(events.filter((event) => event.name === 'override_file_confirm')).toHaveLength(1);
  expect(open.mock.calls[1][0]).toMatchObject({ fileNum: 1, relativePath: 'folder/b.txt' });
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 8, file_num: 2 } } })
  );
  await waitFor(() => events.some((event) => event.name === 'job_done'));
  expect(writer.close).toHaveBeenCalledTimes(2);
});

test('a failed writer close reports job_error instead of job_done', async () => {
  const writer: WritableWriter = {
    write: jest.fn(async () => {}),
    close: jest.fn(async () => {
      throw new Error('disk full while committing file');
    }),
    abort: jest.fn(async () => {}),
  };
  const abortJob = jest.fn(async () => {});
  const { files, messages, events } = makeFiles({
    sink: { open: jest.fn(async () => writer), abortJob },
  });
  await files.sendFiles({
    id: 15,
    path: '/remote/a.txt',
    to: 'a.txt',
    fileNum: 0,
    isRemote: true,
  });
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        dir: {
          id: 15,
          path: '/remote/a.txt',
          entries: [{ entry_type: 4, name: '', size: 3 }],
        },
      },
    })
  );
  files.handleMessage(
    Message.fromPartial({
      file_response: {
        digest: { id: 15, file_num: 0, is_upload: false, file_size: 3 },
      },
    })
  );
  await waitFor(() => messages.some((message) => message.file_action?.send_confirm));
  files.handleMessage(
    Message.fromPartial({
      file_response: { block: { id: 15, file_num: 0, data: new Uint8Array([1, 2, 3]) } },
    })
  );
  await waitFor(() => (writer.write as jest.Mock).mock.calls.length === 1);
  files.handleMessage(
    Message.fromPartial({ file_response: { done: { id: 15, file_num: 1 } } })
  );
  await waitFor(() => events.some((event) => event.name === 'job_error'));
  expect(events.some((event) => event.name === 'job_done')).toBe(false);
  const error = events.find((event) => event.name === 'job_error')!;
  expect(error).toMatchObject({ id: '15', file_num: '0' });
  expect(String(error.err)).toContain('disk full while committing file');
  expect(writer.abort).toHaveBeenCalled();
  expect(abortJob).toHaveBeenCalledWith(15);
  expect(messages.some((message) => message.file_action?.cancel?.id === 15)).toBe(true);
});
