import { download, type Download } from './OvertureDownload';

declare const OvertureWorker: new () => Worker;
export { OvertureWorker as default };

self.onmessage = (event: MessageEvent<Download>) => {
  void download(event.data, rows => self.postMessage({ rows })).then(result => self.postMessage(result))
    .catch((error: unknown) => self.postMessage({ error: error instanceof Error ? error.message : String(error) }));
};
