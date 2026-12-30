export function selectionPublisher(publish: (anchor: number, head: number) => void, delay: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    send(anchor: number, head: number) {
      clearTimeout(timer);
      timer = setTimeout(() => publish(anchor, head), delay);
    },
    destroy() {
      clearTimeout(timer);
    },
  };
}
