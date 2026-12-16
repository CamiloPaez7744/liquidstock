import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Circle,
  Crop,
  Maximize2,
  Move,
  RotateCcw,
  RotateCw,
  Square,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { haptics } from "../lib/haptics.js";

export type CropAspectId = "1:1" | "4:3" | "3:4";

const ASPECT_CONFIG: Record<CropAspectId, { label: string; ratio: number; outW: number; outH: number }> = {
  "1:1": { label: "Cuadrado 1:1", ratio: 1, outW: 800, outH: 800 },
  "4:3": { label: "Horizontal 4:3", ratio: 4 / 3, outW: 960, outH: 720 },
  "3:4": { label: "Vertical 3:4", ratio: 3 / 4, outW: 720, outH: 960 },
};

const VIEWPORT_MAX_W = 320;
const VIEWPORT_MAX_H = 300;

interface ImageCropModalProps {
  file: File;
  title?: string;
  subtitle?: string;
  defaultAspect?: CropAspectId;
  defaultCircular?: boolean;
  defaultFitMode?: "cover" | "contain";
  onCancel: () => void;
  onConfirm: (croppedFile: File) => void | Promise<void>;
}

export function ImageCropModal({
  file,
  title = "Ajustar y Recortar Imagen",
  subtitle = "Arrastra para mover, haz zoom o gira la imagen antes de subirla.",
  defaultAspect = "1:1",
  defaultCircular = false,
  defaultFitMode = "cover",
  onCancel,
  onConfirm,
}: ImageCropModalProps) {
  const [objectUrl, setObjectUrl] = useState<string>("");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [aspect, setAspect] = useState<CropAspectId>(defaultAspect);
  const [circularMask, setCircularMask] = useState<boolean>(defaultCircular);
  const [fitMode, setFitMode] = useState<"cover" | "contain">(defaultFitMode);
  const [zoom, setZoom] = useState<number>(1);
  const [rotation, setRotation] = useState<number>(0); // 0, 90, 180, 270
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setNaturalSize(null);
    setZoom(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const aspectSpec = ASPECT_CONFIG[aspect];

  // Visual crop box dimensions inside the viewport
  const cropBox = useMemo(() => {
    const r = aspectSpec.ratio;
    let w = VIEWPORT_MAX_W;
    let h = w / r;
    if (h > VIEWPORT_MAX_H) {
      h = VIEWPORT_MAX_H;
      w = h * r;
    }
    return { w: Math.round(w), h: Math.round(h) };
  }, [aspectSpec.ratio]);

  // Effective rotated image dimensions
  const rotatedSize = useMemo(() => {
    if (!naturalSize) return null;
    const swapped = rotation % 180 !== 0;
    return {
      w: swapped ? naturalSize.h : naturalSize.w,
      h: swapped ? naturalSize.w : naturalSize.h,
    };
  }, [naturalSize, rotation]);

  // Base scale at zoom = 1 so the image either covers or fits cleanly inside cropBox
  const baseScale = useMemo(() => {
    if (!rotatedSize) return 1;
    const scaleX = cropBox.w / rotatedSize.w;
    const scaleY = cropBox.h / rotatedSize.h;
    return fitMode === "cover" ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
  }, [rotatedSize, cropBox.w, cropBox.h, fitMode]);

  const effectiveScale = baseScale * zoom;

  const clampOffset = (nextX: number, nextY: number, z = zoom): { x: number; y: number } => {
    if (!rotatedSize) return { x: nextX, y: nextY };
    const dispW = rotatedSize.w * baseScale * z;
    const dispH = rotatedSize.h * baseScale * z;
    const maxX = Math.max(cropBox.w * 0.45, Math.abs(dispW - cropBox.w) / 2 + 24);
    const maxY = Math.max(cropBox.h * 0.45, Math.abs(dispH - cropBox.h) / 2 + 24);
    return {
      x: Math.max(-maxX, Math.min(maxX, nextX)),
      y: Math.max(-maxY, Math.min(maxY, nextY)),
    };
  };

  const handleReset = () => {
    haptics.tap();
    setZoom(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  };

  const handleRotate = () => {
    haptics.tap();
    setRotation((prev) => (prev + 90) % 360);
    setOffset({ x: 0, y: 0 });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    setOffset(clampOffset(drag.origX + dx, drag.origY + dy));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId === e.pointerId) {
      dragStateRef.current = null;
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const step = e.deltaY > 0 ? -0.1 : 0.1;
    setZoom((prev) => {
      const next = Math.round(Math.max(0.5, Math.min(3, prev + step)) * 100) / 100;
      setOffset((o) => clampOffset(o.x, o.y, next));
      return next;
    });
  };

  const handleExportAndConfirm = async () => {
    const img = imgRef.current;
    if (!img || !naturalSize) return;
    setExporting(true);
    setError(null);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = aspectSpec.outW;
      canvas.height = aspectSpec.outH;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("No se pudo inicializar el editor de imagen.");

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // Map viewport cropBox coordinates identically onto output canvas coordinates
      const outputRatio = canvas.width / cropBox.w;

      ctx.save();
      ctx.translate(canvas.width / 2 + offset.x * outputRatio, canvas.height / 2 + offset.y * outputRatio);
      ctx.rotate((rotation * Math.PI) / 180);
      const drawW = naturalSize.w * effectiveScale * outputRatio;
      const drawH = naturalSize.h * effectiveScale * outputRatio;
      ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      const preserveTransparency =
        file.type === "image/png" || file.type === "image/webp" || fitMode === "contain";
      const targetMime = preserveTransparency ? "image/png" : "image/jpeg";
      const targetExt = preserveTransparency ? "png" : "jpg";

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), targetMime, preserveTransparency ? undefined : 0.9),
      );
      if (!blob) throw new Error("No se pudo generar la imagen recortada.");

      const baseName = file.name.replace(/\.[^.]+$/, "").slice(0, 48) || "imagen";
      const croppedFile = new File([blob], `${baseName}.${targetExt}`, {
        type: targetMime,
        lastModified: Date.now(),
      });

      await onConfirm(croppedFile);
    } catch (err) {
      haptics.blocked();
      setError(err instanceof Error ? err.message : "No se pudo procesar la imagen.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/80 backdrop-blur-sm sm:items-center sm:p-4">
      <div className="material-thick safe-bottom flex max-h-[94dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border border-white/15 sm:rounded-3xl">
        {/* Cabecera */}
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <Crop className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="truncate font-display text-sm font-bold text-foreground">{title}</h3>
              <p className="truncate text-[11px] text-muted-foreground">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={exporting}
            onClick={onCancel}
            className="press-response flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Cuerpo */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Lienzo interactivo */}
          <div className="flex flex-col items-center gap-2">
            <div
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onWheel={handleWheel}
              style={{ width: cropBox.w, height: cropBox.h }}
              className="relative select-none touch-none overflow-hidden rounded-2xl border-2 border-primary/70 bg-[#0d101b] shadow-inner cursor-grab active:cursor-grabbing"
            >
              {/* Fondo ajedrezado sutil para distinguir transparencia en logos PNG */}
              <div
                className="pointer-events-none absolute inset-0 opacity-20"
                style={{
                  backgroundImage:
                    "linear-gradient(45deg, #2b3248 25%, transparent 25%), linear-gradient(-45deg, #2b3248 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2b3248 75%), linear-gradient(-45deg, transparent 75%, #2b3248 75%)",
                  backgroundSize: "16px 16px",
                  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                }}
              />

              {objectUrl && (
                <img
                  ref={imgRef}
                  src={objectUrl}
                  alt="Vista previa"
                  draggable={false}
                  onLoad={(e) => {
                    const el = e.currentTarget;
                    setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
                  }}
                  style={
                    naturalSize
                      ? {
                          position: "absolute",
                          left: "50%",
                          top: "50%",
                          width: naturalSize.w,
                          height: naturalSize.h,
                          maxWidth: "none",
                          maxHeight: "none",
                          transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${effectiveScale})`,
                          transformOrigin: "center center",
                        }
                      : { opacity: 0 }
                  }
                  className="pointer-events-none select-none"
                />
              )}

              {/* Guías visuales de recorte (regla de tercios o máscara circular) */}
              {circularMask ? (
                <div
                  className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-white/75"
                  style={{ boxShadow: "0 0 0 999px rgba(0, 0, 0, 0.55)" }}
                />
              ) : (
                <div className="pointer-events-none absolute inset-0">
                  <div className="absolute inset-x-0 top-1/3 border-t border-white/20" />
                  <div className="absolute inset-x-0 top-2/3 border-t border-white/20" />
                  <div className="absolute inset-y-0 left-1/3 border-l border-white/20" />
                  <div className="absolute inset-y-0 left-2/3 border-l border-white/20" />
                </div>
              )}
            </div>

            <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Move className="h-3 w-3 text-primary" />
              Arrastra la imagen para encuadrar · Usa zoom para acercar o alejar
            </p>
          </div>

          {/* Control de Zoom */}
          <div className="space-y-1.5 rounded-2xl border border-white/10 bg-background/60 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">Zoom</span>
              <span className="font-bold tabular-nums text-primary">{Math.round(zoom * 100)}%</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  haptics.tap();
                  setZoom((z) => {
                    const next = Math.max(0.5, Math.round((z - 0.15) * 100) / 100);
                    setOffset((o) => clampOffset(o.x, o.y, next));
                    return next;
                  });
                }}
                className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <input
                type="range"
                min={0.5}
                max={3}
                step={0.02}
                value={zoom}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setZoom(next);
                  setOffset((o) => clampOffset(o.x, o.y, next));
                }}
                className="h-2 flex-1 cursor-pointer accent-primary"
              />
              <button
                type="button"
                onClick={() => {
                  haptics.tap();
                  setZoom((z) => {
                    const next = Math.min(3, Math.round((z + 0.15) * 100) / 100);
                    setOffset((o) => clampOffset(o.x, o.y, next));
                    return next;
                  });
                }}
                className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Opciones de Encuadre, Proporción y Rotación */}
          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="block text-[11px] font-semibold text-muted-foreground">
                Proporción
              </span>
              <div className="flex gap-1">
                {(Object.keys(ASPECT_CONFIG) as CropAspectId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      haptics.tap();
                      setAspect(id);
                      if (id !== "1:1") setCircularMask(false);
                      setOffset({ x: 0, y: 0 });
                    }}
                    className={`press-response flex-1 rounded-xl border py-1.5 text-[11px] font-bold ${
                      aspect === id
                        ? "border-primary bg-primary/20 text-primary"
                        : "border-white/10 bg-secondary/60 text-muted-foreground"
                    }`}
                  >
                    {id}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-[11px] font-semibold text-muted-foreground">
                Ajuste inicial
              </span>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => {
                    haptics.tap();
                    setFitMode("cover");
                    setZoom(1);
                    setOffset({ x: 0, y: 0 });
                  }}
                  className={`press-response flex-1 rounded-xl border py-1.5 text-[11px] font-bold ${
                    fitMode === "cover"
                      ? "border-primary bg-primary/20 text-primary"
                      : "border-white/10 bg-secondary/60 text-muted-foreground"
                  }`}
                >
                  Llenar
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptics.tap();
                    setFitMode("contain");
                    setZoom(1);
                    setOffset({ x: 0, y: 0 });
                  }}
                  className={`press-response flex flex-1 items-center justify-center gap-1 rounded-xl border py-1.5 text-[11px] font-bold ${
                    fitMode === "contain"
                      ? "border-primary bg-primary/20 text-primary"
                      : "border-white/10 bg-secondary/60 text-muted-foreground"
                  }`}
                >
                  <Maximize2 className="h-3 w-3" />
                  Completa
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRotate}
              className="press-response flex items-center gap-1.5 rounded-xl bg-secondary px-3 py-1.5 text-xs font-semibold text-foreground"
            >
              <RotateCw className="h-3.5 w-3.5 text-primary" />
              Girar 90°
            </button>
            {aspect === "1:1" && (
              <button
                type="button"
                onClick={() => {
                  haptics.tap();
                  setCircularMask((v) => !v);
                }}
                className={`press-response flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${
                  circularMask
                    ? "bg-accent/20 text-accent"
                    : "bg-secondary text-muted-foreground hover:text-foreground"
                }`}
              >
                {circularMask ? <Circle className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
                {circularMask ? "Guía circular" : "Guía cuadrada"}
              </button>
            )}
            <button
              type="button"
              onClick={handleReset}
              className="press-response ml-auto flex items-center gap-1 rounded-xl bg-secondary px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Centrar
            </button>
          </div>

          {error && (
            <div className="rounded-xl border border-destructive/40 bg-destructive/15 px-3 py-2 text-xs font-semibold text-destructive">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2.5 border-t border-white/10 px-5 py-3.5">
          <button
            type="button"
            disabled={exporting}
            onClick={onCancel}
            className="press-response min-h-11 rounded-xl bg-secondary px-4 text-xs font-bold text-foreground disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={exporting || !naturalSize}
            onClick={() => void handleExportAndConfirm()}
            className="press-response flex min-h-11 items-center gap-1.5 rounded-xl bg-primary px-5 text-xs font-bold text-primary-foreground disabled:opacity-50"
          >
            <Check className="h-4 w-4" />
            {exporting ? "Subiendo imagen..." : "Aplicar y Subir"}
          </button>
        </div>
      </div>
    </div>
  );
}
