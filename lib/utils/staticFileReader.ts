import { closeSync, fstatSync, openSync, readSync, type Stats, statSync } from 'node:fs';

const IS_WINDOWS = process.platform === 'win32';

interface OpenStaticFile {
  readonly fd: number;
  readonly ino: number;
  readonly dev: number;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    return;
  }
}

export function statPath(filePath: string): Stats | undefined {
  try {
    return statSync(filePath, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

export class StaticFileReader {
  private readonly files = new Map<string, OpenStaticFile>();

  public constructor(
    private readonly maxFileBytes = 64 * 1024,
    private readonly maxOpen = 64,
  ) {}

  public read(filePath: string, stats: Stats): Uint8Array<ArrayBuffer> | undefined {
    if (IS_WINDOWS || stats.size > this.maxFileBytes) {
      return undefined;
    }

    const entry = this.entry(filePath, stats);

    if (entry === undefined) {
      return undefined;
    }

    const bytes = new Uint8Array(stats.size);

    try {
      return readSync(entry.fd, bytes, 0, stats.size, 0) === stats.size ? bytes : undefined;
    } catch {
      this.forget(filePath, entry);

      return undefined;
    }
  }

  public release(filePath: string): void {
    const entry = this.files.get(filePath);

    if (entry !== undefined) {
      this.forget(filePath, entry);
    }
  }

  public close(): void {
    for (const entry of this.files.values()) {
      closeQuietly(entry.fd);
    }

    this.files.clear();
  }

  private entry(filePath: string, stats: Stats): OpenStaticFile | undefined {
    const existing = this.files.get(filePath);

    if (existing !== undefined) {
      if (existing.ino === stats.ino && existing.dev === stats.dev) {
        return existing;
      }

      this.forget(filePath, existing);
    }

    let fd: number;

    try {
      fd = openSync(filePath, 'r');
    } catch {
      return undefined;
    }

    let opened: Stats;

    try {
      opened = fstatSync(fd);
    } catch {
      closeQuietly(fd);

      return undefined;
    }

    if (opened.ino !== stats.ino || opened.dev !== stats.dev || !opened.isFile()) {
      closeQuietly(fd);

      return undefined;
    }

    while (this.files.size >= this.maxOpen) {
      const oldest = this.files.entries().next();

      if (oldest.done) {
        closeQuietly(fd);

        return undefined;
      }

      const [oldestPath, oldestEntry] = oldest.value;

      this.forget(oldestPath, oldestEntry);
    }

    const entry: OpenStaticFile = {
      fd,
      ino: stats.ino,
      dev: stats.dev,
    };

    this.files.set(filePath, entry);

    return entry;
  }

  private forget(filePath: string, entry: OpenStaticFile): void {
    this.files.delete(filePath);
    closeQuietly(entry.fd);
  }
}
