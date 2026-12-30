import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { DirectoryPickerModalProps } from "../src/components/shared/DirectoryPickerModal.tsx";

export function DirectoryPickerModal(props: DirectoryPickerModalProps) {
  const callbacks = useRef(props);
  callbacks.current = props;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!props.isOpen) return;
    let active = true;
    setFailed(false);
    invoke<string | null>("choose_folder").then(path => {
      if (active && path) callbacks.current.onSelect(path);
    }).catch(() => {
      if (active) setFailed(true);
    }).finally(() => {
      if (active) callbacks.current.onClose();
    });
    return () => { active = false; };
  }, [props.isOpen]);
  return failed ? <span role="alert">Folder picker unavailable. Enter the path manually.</span> : null;
}
