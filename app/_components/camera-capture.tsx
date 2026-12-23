'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * In-browser capture with `getUserMedia`.
 *
 * Shipped in Pass 8 for §15.2's photo answers, lifted out of
 * `answer-controls.tsx` in Pass 9 so the identity check could use the SAME
 * component rather than a second one. That matters beyond tidiness: the camera
 * is where the hard-won behaviour lives — the stream attachment that does not
 * race the render, the readiness gate the E2E specs wait on, and the three
 * failure messages a candidate can act on — and a parallel implementation would
 * have had to rediscover all three.
 *
 * Opened only when the person asks, and the stream is stopped the moment the
 * panel closes. An exam runner must not hold a camera open in the background,
 * both because the indicator light is alarming and because somebody has
 * consented to a photograph, not to being filmed. Pass 9 leans on that harder
 * than Pass 8 did: it is the same promise the consent screen makes in words.
 *
 * Every failure is reported in words a candidate can act on. "Permission denied"
 * and "no camera found" lead to different next steps, and in a lab at 09:00 the
 * difference is whether they raise a hand or try another route.
 */
export function CameraCapture({
  disabled,
  onCapture,
  /**
   * Which camera to ask for.
   *
   * `environment` (the back camera on a tablet) is right for photographing a
   * page of working or an ID card held up to the device; `user` is the only
   * sensible answer for a photograph OF the candidate. A laptop has one camera
   * and ignores the hint.
   */
  facingMode = 'environment',
  /** Overrides for the identity and snapshot flows, which say different things. */
  openLabel = 'Open the camera',
  shootLabel = 'Take the photo',
  testIdPrefix = 'camera',
}: {
  disabled: boolean;
  onCapture: (file: File) => Promise<void>;
  facingMode?: 'environment' | 'user';
  openLabel?: string;
  shootLabel?: string;
  testIdPrefix?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gone = useRef(false);

  const stop = useCallback(() => {
    setStream((current) => {
      current?.getTracks().forEach((track) => track.stop());
      return null;
    });
    setReady(false);
  }, []);

  /**
   * Attach the stream in an EFFECT, keyed to the stream itself.
   *
   * The first version attached it inside a `requestAnimationFrame` after calling
   * `getUserMedia`, which raced the render that creates the element: under load
   * the frame fired before the `<video>` existed and the preview stayed blank
   * with no error anywhere. Holding the stream in state and attaching when both
   * it and the element exist is the version that cannot race — React guarantees
   * the ref is populated before effects run.
   */
  useEffect(() => {
    const element = videoRef.current;
    if (!element || !stream) return;

    element.srcObject = stream;
    const onReady = () => setReady(element.videoWidth > 0);
    element.addEventListener('loadedmetadata', onReady);
    element.addEventListener('canplay', onReady);
    void element.play().catch(() => {
      // Autoplay refusal is reported by the readiness flag, not thrown at the
      // candidate: the preview simply never becomes usable and the alternative
      // route is one button away.
    });

    return () => {
      element.removeEventListener('loadedmetadata', onReady);
      element.removeEventListener('canplay', onReady);
    };
  }, [stream]);

  // The stream must not outlive the component, however the candidate leaves.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      stop();
    };
  }, [stop]);

  async function start() {
    setError(null);
    try {
      const opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode, width: { ideal: 1600 } },
        audio: false,
      });
      // Permission can be granted after the candidate has moved on; the camera
      // must not then stay on with nothing on screen showing it.
      if (gone.current) {
        opened.getTracks().forEach((track) => track.stop());
        return;
      }
      setStream(opened);
    } catch (cause) {
      const name = cause instanceof Error ? cause.name : '';
      setError(
        name === 'NotAllowedError'
          ? 'The browser blocked the camera. Allow camera access for this page, or ask the invigilator for the alternative.'
          : name === 'NotFoundError'
            ? 'No camera was found on this machine. Tell the invigilator — they can let you continue without it.'
            : 'The camera could not be opened. Tell the invigilator — they can let you continue without it.',
      );
    }
  }

  async function shoot() {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;

    setBusy(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')?.drawImage(video, 0, 0);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.92),
      );
      if (!blob) {
        setError('The photo could not be captured. Try again.');
        return;
      }

      await onCapture(new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' }));
      stop();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="capture-panel">
      {error ? (
        <p className="alert" role="alert" data-testid={`${testIdPrefix}-error`}>
          {error}
        </p>
      ) : null}

      {stream === null ? (
        <button
          className="btn outline"
          type="button"
          disabled={disabled}
          data-testid={`${testIdPrefix}-open`}
          onClick={() => void start()}
        >
          {openLabel}
        </button>
      ) : (
        <>
          {/* A live camera preview has no audio track and nothing to caption. */}
          <video
            ref={videoRef}
            className="camera-preview"
            playsInline
            muted
            data-testid={`${testIdPrefix}-preview`}
            data-ready={ready ? 'true' : 'false'}
          />
          <div className="capture-actions">
            <button
              className="btn primary"
              type="button"
              disabled={disabled || busy || !ready}
              data-testid={`${testIdPrefix}-shoot`}
              onClick={() => void shoot()}
            >
              {busy ? 'Saving…' : ready ? shootLabel : 'Starting the camera…'}
            </button>
            <button
              className="btn outline"
              type="button"
              data-testid={`${testIdPrefix}-close`}
              onClick={stop}
            >
              Close the camera
            </button>
          </div>
        </>
      )}
    </div>
  );
}
