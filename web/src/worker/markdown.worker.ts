import { parseMarkdown } from '../ui/markdown';

self.onmessage = (event: MessageEvent<string>) => {
  self.postMessage(parseMarkdown(event.data));
};
