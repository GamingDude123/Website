/* A small drawing surface: pen with colour, eraser, undo/redo, load a picture onto it. */

export class Sketchpad {
  constructor(canvas, { size = 512, onChange = () => {}, onStrokeEnd = () => {}, onDraw = () => {} } = {}) {
    this.canvas = canvas;
    this.size = size;
    this.ctx = canvas.getContext("2d", { willReadFrequently: true });
    this.onChange = onChange;
    this.onStrokeEnd = onStrokeEnd;
    this.onDraw = onDraw;   // called while the pen is moving
    this.tool = "pen";
    this.color = "#000000";
    this.brush = 8;
    this.undoStack = [];
    this.redoStack = [];
    this.drawing = false;
    this.last = null;
    canvas.width = canvas.height = size;
    this.fill();
    canvas.addEventListener("pointerdown", (e) => this.down(e));
    canvas.addEventListener("pointermove", (e) => this.move(e));
    canvas.addEventListener("pointerup", () => this.up());
    canvas.addEventListener("pointercancel", () => this.up());
  }

  fill() { this.ctx.fillStyle = "#fff"; this.ctx.fillRect(0, 0, this.size, this.size); }
  pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * this.size, y: ((e.clientY - r.top) / r.height) * this.size };
  }
  snapshot() {
    this.undoStack.push(this.ctx.getImageData(0, 0, this.size, this.size));
    if (this.undoStack.length > 30) this.undoStack.shift();
    this.redoStack.length = 0;
    this.onChange();
  }
  stroke(a, b) {
    const c = this.ctx;
    c.strokeStyle = this.tool === "pen" ? this.color : "#fff";
    c.lineWidth = this.tool === "pen" ? this.brush : this.brush * 3;
    c.lineCap = c.lineJoin = "round";
    c.beginPath();
    c.moveTo(a.x, a.y);
    c.lineTo(b.x + 0.01, b.y + 0.01);   // a zero-length line draws nothing; this makes a tap leave a dot
    c.stroke();
  }
  down(e) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    this.canvas.setPointerCapture(e.pointerId);
    this.snapshot();
    this.drawing = true;
    this.last = this.pos(e);
    this.stroke(this.last, this.last);
    this.onDraw();
  }
  move(e) {
    if (!this.drawing) return;
    const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of list.length ? list : [e]) {
      const p = this.pos(ev);
      this.stroke(this.last, p);
      this.last = p;
    }
    this.onDraw();
  }
  up() {
    if (!this.drawing) return;
    this.drawing = false;
    this.onStrokeEnd();
  }

  undo() { this.step(this.undoStack, this.redoStack); }
  redo() { this.step(this.redoStack, this.undoStack); }
  step(from, to) {
    if (!from.length) return;
    to.push(this.ctx.getImageData(0, 0, this.size, this.size));
    this.ctx.putImageData(from.pop(), 0, 0);
    this.onChange();
  }
  clear() { this.snapshot(); this.fill(); }

  /** Draws a picture onto the page, cropped to a square. */
  loadImage(bitmap) {
    this.snapshot();
    this.fill();
    const s = Math.max(this.size / bitmap.width, this.size / bitmap.height);
    this.ctx.drawImage(bitmap, (this.size - bitmap.width * s) / 2, (this.size - bitmap.height * s) / 2, bitmap.width * s, bitmap.height * s);
  }

  pixels() { return this.ctx.getImageData(0, 0, this.size, this.size).data; }
}
