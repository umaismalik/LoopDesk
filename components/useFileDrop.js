"use client";
import { useRef, useState } from "react";

// Drag files from the computer onto an area to attach them.
// Spread `bind` on the drop area and use `dragging` to highlight it.
export default function useFileDrop(onFiles, disabled = false) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  const bind = {
    onDragEnter: (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      if (!disabled) setDragging(true);
    },
    onDragOver: (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = disabled ? "none" : "copy";
    },
    onDragLeave: (event) => {
      if (!hasFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    },
    onDrop: (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      const files = Array.from(event.dataTransfer.files || []);
      if (!disabled && files.length) onFiles(files);
    },
  };
  return { dragging, bind };
}
