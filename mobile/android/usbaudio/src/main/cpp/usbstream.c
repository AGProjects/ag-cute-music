/*
 * AG CuteMusic's USB audio streaming (UsbStream.kt): PCM to a USB audio device's isochronous OUT endpoint through
 * Linux's usbfs, on the file descriptor Android's UsbDeviceConnection gives (its interfaces claimed and set up from
 * Kotlin: UsbAudioDevice.kt). No libusb.
 *
 * - A ring buffer the player writes into (nativeWrite); a thread keeps URBS_IN_FLIGHT URBs of PACKETS_PER_URB packets
 *   queued, filled from the ring (silence when it runs dry or while paused), and reaps them as the device takes them.
 * - Packet sizes: the frames per packet as a Q16.16 fraction (44.1 kHz at 1 ms: 44.1 frames, 44 or 45 a packet),
 *   corrected by the device's feedback endpoint when it has one (asynchronous devices: their own clock decides).
 * - Frames played: counted as the URBs carrying them complete (the player's position: UsbAudioSink).
 * - The device gone (unplugged): failed set, the thread ends; the sink falls back to Android's audio.
 */

#include <errno.h>
#include <jni.h>
#include <linux/usb/ch9.h>
#include <linux/usbdevice_fs.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <unistd.h>
#include <android/log.h>

#define TAG "UsbAudio"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, TAG, __VA_ARGS__)

#define URBS_IN_FLIGHT 6
#define MAX_PACKETS_PER_URB 64

typedef struct {
    int fd;
    unsigned char ep_out, ep_feedback;
    int max_packet;           /* bytes a packet may hold (wMaxPacketSize) */
    int frame_bytes;          /* bytes a frame: channels x subframe size */
    int packets_per_urb;
    int64_t nominal_q16;      /* frames a packet, Q16.16, from the sample rate */
    _Atomic int64_t fpp_q16;  /* the same, as the feedback corrects it */
    int64_t acc_q16;          /* the fraction carried from packet to packet */
    int feedback_bytes;       /* the feedback packet's length (3 or 4); its format told by what arrives */
    int feedback_period;      /* data packet period, in feedback units (frames or microframes) */

    pthread_mutex_t lock;     /* the ring */
    uint8_t *ring;
    size_t ring_size, rpos, wpos, used;
    unsigned generation;      /* raised by a flush: frames of URBs filled before it are not counted as played */

    _Atomic int paused, running, failed;
    _Atomic int64_t frames_played;
    int outstanding;          /* URBs submitted, not reaped (the thread's) */

    pthread_t thread;
    struct usbdevfs_urb *urbs[URBS_IN_FLIGHT];
    int real_frames[URBS_IN_FLIGHT];
    unsigned urb_generation[URBS_IN_FLIGHT];
    struct usbdevfs_urb *feedback_urb;
    uint8_t feedback_buffer[8];
} stream_t;

static struct usbdevfs_urb *iso_urb(int packets, int bytes) {
    struct usbdevfs_urb *urb = calloc(1, sizeof(struct usbdevfs_urb) + packets * sizeof(struct usbdevfs_iso_packet_desc));
    if (urb && bytes > 0) {
        urb->buffer = calloc(1, bytes);
        if (!urb->buffer) {
            free(urb);
            return NULL;
        }
    }
    return urb;
}

static void free_urb(struct usbdevfs_urb *urb) {
    if (!urb) return;
    if (urb->buffer) free(urb->buffer);
    free(urb);
}

/* An OUT URB filled: its packets' sizes from the frames-per-packet fraction, their bytes from the ring (silence when
 * empty or paused); returns the frames of real audio in it */
static int fill(stream_t *s, struct usbdevfs_urb *urb, unsigned *generation) {
    uint8_t *out = urb->buffer;
    int total = 0, real = 0;
    int64_t fpp = atomic_load(&s->fpp_q16);
    int max_frames = s->max_packet / s->frame_bytes;
    int paused = atomic_load(&s->paused);
    pthread_mutex_lock(&s->lock);
    *generation = s->generation;
    for (int p = 0; p < s->packets_per_urb; p++) {
        s->acc_q16 += fpp;
        int frames = (int) (s->acc_q16 >> 16);
        s->acc_q16 &= 0xffff;
        if (frames > max_frames) frames = max_frames;
        int bytes = frames * s->frame_bytes;
        int take = 0;
        if (!paused) {
            take = bytes;
            if ((size_t) take > s->used) take = (int) (s->used - s->used % s->frame_bytes);
            int first = take;
            if ((size_t) first > s->ring_size - s->rpos) first = (int) (s->ring_size - s->rpos);
            memcpy(out + total, s->ring + s->rpos, first);
            if (take > first) memcpy(out + total + first, s->ring, take - first);
            s->rpos = (s->rpos + take) % s->ring_size;
            s->used -= take;
            real += take / s->frame_bytes;
        }
        if (take < bytes) memset(out + total + take, 0, bytes - take);
        urb->iso_frame_desc[p].length = bytes;
        urb->iso_frame_desc[p].actual_length = 0;
        urb->iso_frame_desc[p].status = 0;
        total += bytes;
    }
    pthread_mutex_unlock(&s->lock);
    urb->type = USBDEVFS_URB_TYPE_ISO;
    urb->endpoint = s->ep_out;
    urb->flags = USBDEVFS_URB_ISO_ASAP;
    urb->number_of_packets = s->packets_per_urb;
    urb->buffer_length = total;
    urb->actual_length = 0;
    urb->status = 0;
    return real;
}

static int submit(stream_t *s, struct usbdevfs_urb *urb) {
    while (ioctl(s->fd, USBDEVFS_SUBMITURB, urb) < 0) {
        if (errno == EINTR) continue;
        LOGW("submit to 0x%02x: %s", urb->endpoint, strerror(errno));
        return -1;
    }
    s->outstanding++;
    return 0;
}

static void prepare_feedback(stream_t *s) {
    struct usbdevfs_urb *urb = s->feedback_urb;
    memset(s->feedback_buffer, 0, sizeof(s->feedback_buffer));
    urb->type = USBDEVFS_URB_TYPE_ISO;
    urb->endpoint = s->ep_feedback;
    urb->flags = USBDEVFS_URB_ISO_ASAP;
    urb->number_of_packets = 1;
    urb->buffer = s->feedback_buffer;
    urb->buffer_length = s->feedback_bytes;
    urb->iso_frame_desc[0].length = s->feedback_bytes;
    urb->iso_frame_desc[0].actual_length = 0;
    urb->status = 0;
}

/* The device's rate, as frames per packet: 3 bytes are 10.14 (full speed), 4 bytes 16.16 (high speed); a value far
 * from the nominal one tried in the other format (devices that send the other one, as Linux's freqshift does), then
 * dropped */
static void take_feedback(stream_t *s) {
    int n = s->feedback_urb->iso_frame_desc[0].actual_length;
    if (n < 3 || s->feedback_urb->iso_frame_desc[0].status != 0) return;
    const uint8_t *b = s->feedback_buffer;
    int64_t value = b[0] | (b[1] << 8) | ((int64_t) b[2] << 16);
    if (n >= 4) value |= (int64_t) b[3] << 24;
    int64_t low = s->nominal_q16 * 9 / 10, high = s->nominal_q16 * 11 / 10;
    int64_t candidates[3] = { n >= 4 ? value : value << 2, n >= 4 ? value << 2 : value, value >> 2 };
    for (int c = 0; c < 3; c++) {
        int64_t q16 = candidates[c] * s->feedback_period;
        if (q16 > low && q16 < high) {
            atomic_store(&s->fpp_q16, q16);
            return;
        }
    }
}

static void *run(void *arg) {
    stream_t *s = arg;
    setpriority(PRIO_PROCESS, gettid(), -16);     /* (as Android's audio threads: ANDROID_PRIORITY_AUDIO) */
    for (int i = 0; i < URBS_IN_FLIGHT; i++) {
        s->real_frames[i] = fill(s, s->urbs[i], &s->urb_generation[i]);
        s->urbs[i]->usercontext = (void *) (intptr_t) i;
        if (submit(s, s->urbs[i]) < 0) {
            atomic_store(&s->failed, 1);
            atomic_store(&s->running, 0);
            break;
        }
    }
    if (s->feedback_urb && atomic_load(&s->running)) {
        prepare_feedback(s);
        s->feedback_urb->usercontext = (void *) (intptr_t) -1;
        if (submit(s, s->feedback_urb) < 0) {
            /* no feedback: the nominal rate */
        }
    }
    while (s->outstanding > 0) {
        struct usbdevfs_urb *done = NULL;
        if (ioctl(s->fd, USBDEVFS_REAPURB, &done) < 0) {
            if (errno == EINTR) continue;
            LOGW("reap: %s", strerror(errno));
            atomic_store(&s->failed, 1);
            atomic_store(&s->running, 0);
            break;            /* (ENODEV: unplugged; what is still queued dies with it) */
        }
        s->outstanding--;
        int running = atomic_load(&s->running);
        if (done == s->feedback_urb) {
            if (done->status == 0) take_feedback(s);
            if (running) {
                prepare_feedback(s);
                submit(s, done);
            }
            continue;
        }
        int i = (int) (intptr_t) done->usercontext;
        pthread_mutex_lock(&s->lock);
        unsigned generation = s->generation;
        pthread_mutex_unlock(&s->lock);
        if (done->status == 0 && s->urb_generation[i] == generation) atomic_fetch_add(&s->frames_played, s->real_frames[i]);
        if (running) {
            s->real_frames[i] = fill(s, done, &s->urb_generation[i]);
            if (submit(s, done) < 0) {
                atomic_store(&s->failed, 1);
                atomic_store(&s->running, 0);
                for (int j = 0; j < URBS_IN_FLIGHT; j++) ioctl(s->fd, USBDEVFS_DISCARDURB, s->urbs[j]);
                if (s->feedback_urb) ioctl(s->fd, USBDEVFS_DISCARDURB, s->feedback_urb);
            }
        }
    }
    LOGI("stream on 0x%02x ended%s", s->ep_out, atomic_load(&s->failed) ? " (failed)" : "");
    return NULL;
}

static stream_t *handle(jlong h) { return (stream_t *) (intptr_t) h; }

JNIEXPORT jlong JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeStart(JNIEnv *env, jclass cls, jint fd, jint ep_out, jint max_packet,
                                                   jint frame_bytes, jint sample_rate, jint packets_per_second,
                                                   jint packets_per_urb, jint ep_feedback, jint feedback_bytes,
                                                   jint feedback_period, jint ring_bytes) {
    stream_t *s = calloc(1, sizeof(stream_t));
    if (!s) return 0;
    s->fd = fd;
    s->ep_out = (unsigned char) ep_out;
    s->ep_feedback = (unsigned char) ep_feedback;
    s->max_packet = max_packet;
    s->frame_bytes = frame_bytes;
    s->packets_per_urb = packets_per_urb < 1 ? 1 : packets_per_urb > MAX_PACKETS_PER_URB ? MAX_PACKETS_PER_URB : packets_per_urb;
    s->nominal_q16 = ((int64_t) sample_rate << 16) / packets_per_second;
    atomic_store(&s->fpp_q16, s->nominal_q16);
    s->feedback_bytes = feedback_bytes;
    s->feedback_period = feedback_period < 1 ? 1 : feedback_period;
    s->ring_size = (size_t) ring_bytes - ring_bytes % frame_bytes;
    s->ring = malloc(s->ring_size);
    pthread_mutex_init(&s->lock, NULL);
    int ok = s->ring != NULL;
    for (int i = 0; ok && i < URBS_IN_FLIGHT; i++) {
        s->urbs[i] = iso_urb(s->packets_per_urb, s->packets_per_urb * max_packet);
        ok = s->urbs[i] != NULL;
    }
    if (ok && ep_feedback) {
        s->feedback_urb = iso_urb(1, 0);
        ok = s->feedback_urb != NULL;
    }
    atomic_store(&s->running, 1);
    if (!ok || pthread_create(&s->thread, NULL, run, s) != 0) {
        for (int i = 0; i < URBS_IN_FLIGHT; i++) free_urb(s->urbs[i]);
        if (s->feedback_urb) free(s->feedback_urb);
        free(s->ring);
        pthread_mutex_destroy(&s->lock);
        free(s);
        return 0;
    }
    LOGI("stream on 0x%02x: %d Hz, %d bytes a frame, %d packets/s, %d a URB, feedback 0x%02x (%d bytes, x%d)",
         ep_out, sample_rate, frame_bytes, packets_per_second, s->packets_per_urb, ep_feedback, feedback_bytes,
         feedback_period);
    return (jlong) (intptr_t) s;
}

/* As much of data[offset, offset + length) as the ring takes, whole frames; the bytes taken */
JNIEXPORT jint JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeWrite(JNIEnv *env, jclass cls, jlong h, jbyteArray data, jint offset,
                                                   jint length) {
    stream_t *s = handle(h);
    if (!s || atomic_load(&s->failed)) return -1;
    pthread_mutex_lock(&s->lock);
    size_t space = s->ring_size - s->used;
    size_t take = (size_t) length < space ? (size_t) length : space;
    take -= take % s->frame_bytes;
    size_t first = take;
    if (first > s->ring_size - s->wpos) first = s->ring_size - s->wpos;
    (*env)->GetByteArrayRegion(env, data, offset, (jsize) first, (jbyte *) s->ring + s->wpos);
    if (take > first) (*env)->GetByteArrayRegion(env, data, offset + (jint) first, (jsize) (take - first), (jbyte *) s->ring);
    s->wpos = (s->wpos + take) % s->ring_size;
    s->used += take;
    pthread_mutex_unlock(&s->lock);
    return (jint) take;
}

JNIEXPORT jint JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeQueued(JNIEnv *env, jclass cls, jlong h) {
    stream_t *s = handle(h);
    if (!s) return 0;
    pthread_mutex_lock(&s->lock);
    jint used = (jint) s->used;
    pthread_mutex_unlock(&s->lock);
    return used;
}

JNIEXPORT jlong JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeFramesPlayed(JNIEnv *env, jclass cls, jlong h) {
    stream_t *s = handle(h);
    return s ? atomic_load(&s->frames_played) : 0;
}

JNIEXPORT void JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativePause(JNIEnv *env, jclass cls, jlong h, jboolean paused) {
    stream_t *s = handle(h);
    if (s) atomic_store(&s->paused, paused ? 1 : 0);
}

/* The ring emptied (a seek): what is already in the URBs still plays (some ms) */
JNIEXPORT void JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeFlush(JNIEnv *env, jclass cls, jlong h) {
    stream_t *s = handle(h);
    if (!s) return;
    pthread_mutex_lock(&s->lock);
    s->rpos = s->wpos = s->used = 0;
    s->generation++;
    pthread_mutex_unlock(&s->lock);
}

JNIEXPORT jboolean JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeFailed(JNIEnv *env, jclass cls, jlong h) {
    stream_t *s = handle(h);
    return s && atomic_load(&s->failed) ? JNI_TRUE : JNI_FALSE;
}

/* The device's rate as its feedback says, in Hz x 1000 (0: none yet) */
JNIEXPORT jlong JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeFeedbackMilliHz(JNIEnv *env, jclass cls, jlong h, jint packets_per_second) {
    stream_t *s = handle(h);
    if (!s || !s->feedback_urb) return 0;
    return (jlong) ((atomic_load(&s->fpp_q16) * packets_per_second * 1000) >> 16);
}

/* Stopped: the queued URBs discarded and reaped, the thread joined, everything freed */
JNIEXPORT void JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeStop(JNIEnv *env, jclass cls, jlong h) {
    stream_t *s = handle(h);
    if (!s) return;
    atomic_store(&s->running, 0);
    for (int i = 0; i < URBS_IN_FLIGHT; i++) ioctl(s->fd, USBDEVFS_DISCARDURB, s->urbs[i]);
    if (s->feedback_urb) ioctl(s->fd, USBDEVFS_DISCARDURB, s->feedback_urb);
    pthread_join(s->thread, NULL);
    for (int i = 0; i < URBS_IN_FLIGHT; i++) free_urb(s->urbs[i]);
    if (s->feedback_urb) free(s->feedback_urb);   /* (its buffer is the stream's own) */
    free(s->ring);
    pthread_mutex_destroy(&s->lock);
    free(s);
}

/* The device's speed (USB_SPEED_FULL 2, HIGH 3, SUPER 5...), or -1 */
JNIEXPORT jint JNICALL
Java_com_agprojects_usbaudio_UsbStream_nativeSpeed(JNIEnv *env, jclass cls, jint fd) {
    int speed = ioctl(fd, USBDEVFS_GET_SPEED, 0);
    return speed < 0 ? -1 : speed;
}
