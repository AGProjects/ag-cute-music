// The Recorder's microphone on iOS (src/recorder.ts), as android/.../NoiseMeter.kt: the same methods, events and
// figures. The inputs iOS offers: the built-in microphones (each of the device's data sources, "Bottom", "Front",
// "Back", and BOTH: the built-in ones as one stereo stream, where a data source has the stereo polar pattern), a
// headset's, a USB one, a Bluetooth headset's (HFP: asked for only when it is the one chosen, so a Bluetooth
// headset is otherwise left playing music). One read with AVAudioEngine, as the Recorder's profile wants it:
//   voice     the session's default mode: iOS's processing for speech
//   loudest, quietest, nature
//             the measurement mode: no gain control, no processing (what a level meter and a field recording need)
//   stereo    two channels where the input has them (nature), else one
//   lowCut    a 2nd order high-pass at LOW_CUT Hz (wind, handling), before everything else
// The input node goes to a sink node (AVAudioSinkNode: what the hardware gives, as it comes) whose block only copies
// the samples into a ring; a thread of ours reads them from there as Android's loop reads AudioRecord: every 25 ms
// the RMS (each channel's) and the peak in dBFS and the spectrum (of their mix) in BANDS bands spaced logarithmically
// from LOW to HIGH Hz, from an FFT of the last FFT_SIZE samples, sent as "NoiseMeterLevels"; "NoiseMeterInputs"
// when an input or output comes or goes.
// Recording (record(path, format)): the same samples written as 16 bit WAV ("wav"), 24 bit WAV ("wav24"), or AAC
// in an MP4 (.m4a: voice), the last PREROLL seconds measured before it first; the app goes on with the screen off
// (the audio background mode, the microphone in use). Every CHECKPOINT seconds what is recorded so far is made good on
// the storage, should the app crash: a WAV's header told its length; AAC also written as it comes as ADTS (audio.aac
// beside the .m4a, which has no index until it is closed), removed once the .m4a is closed. recover(path): the file
// made whole again from those, at the next start. Saved (publish): moved into the app's own folder,
// Documents/Recordings/ (On My iPhone > AG CuteMusic > Recordings in Files), where the library finds it
// (AGMediaLibrary.m: read always, shown with any of this device's sources). Played back (play: a file) with AVAudioPlayer, "NoiseMeterPlayback" at
// its end.
// Monitor (monitor(id)): the input also played, as it comes, on headphones (wired, USB, Bluetooth): the engine's
// own path input -> high-pass -> mixer -> output, so no later than the hardware's buffers; its volume 0 whenever
// the output is not headphones (the speaker would howl). iOS chooses the output, not the app: the outputs offered
// are the headphones in use now.
// No Do Not Disturb on iOS (no API for it): record's silent is ignored, dndAllowed/askDnd not offered.

#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreLocation/CoreLocation.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <UIKit/UIKit.h>
#import <stdatomic.h>
#import <sys/utsname.h>

#pragma clang diagnostic ignored "-Wdeprecated-declarations"     // (recordPermission: AVAudioApplication is iOS 17+)

enum { FFT_SIZE = 4096, BANDS = 48 };
static const double LOW = 25.0;
static const double HIGH = 16000.0;
static const double LOW_CUT = 90.0;
static const double PREROLL = 30.0;      // s heard before Record is pressed, kept and written first
static const double FLOOR_DB = -120.0;
static const double CHECKPOINT = 10.0;   // s of recording between two
static const int BOTH = -2;              // the input id of the built-in microphones together
static const double RING_SECONDS = 2.0;  // what the sink may get ahead of the reader

// What the sink node writes (its block: no locks, no Objective-C) and the reader takes: interleaved floats
typedef struct {
    float *data;
    size_t capacity;            // samples
    _Atomic size_t head;        // samples written so far
    _Atomic size_t tail;        // samples read so far
    int channels;               // kept (1 or 2)
    _Atomic size_t dropped;     // samples the reader was too late for
    _Atomic int layout;         // what the sink is given, for the log: buffers x 100 + channels in the first
} Ring;

static double DB(double value, double factor)
{
    return value > 0 ? MAX(FLOOR_DB, factor * log10(value)) : FLOOR_DB;
}

// in place, radix 2
static void FFT(double *re, double *im, int n)
{
    int j = 0;
    for (int i = 1; i < n; i++) {
        int bit = n >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
            double t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (int size = 2; size <= n; size <<= 1) {
        double angle = -2 * M_PI / size;
        double wr = cos(angle), wi = sin(angle);
        for (int start = 0; start < n; start += size) {
            double cr = 1, ci = 0;
            for (int k = 0; k < size / 2; k++) {
                int a = start + k, b = a + size / 2;
                double tr = re[b] * cr - im[b] * ci;
                double ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr; im[b] = im[a] - ti;
                re[a] += tr; im[a] += ti;
                double next = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = next;
            }
        }
    }
}

// samples as little-endian PCM of bytes (2: 16 bit, 3: 24 bit) a sample
static NSData *PCM(const float *samples, size_t count, int bytes)
{
    NSMutableData *out = [NSMutableData dataWithLength:count * bytes];
    uint8_t *p = out.mutableBytes;
    for (size_t i = 0; i < count; i++) {
        float v = MAX(-1.0f, MIN(1.0f, samples[i]));
        if (bytes == 3) {
            int32_t x = (int32_t)(v * 8388607.0f);
            p[0] = x & 0xff; p[1] = (x >> 8) & 0xff; p[2] = (x >> 16) & 0xff;
        } else {
            int16_t x = (int16_t)(v * 32767.0f);
            p[0] = x & 0xff; p[1] = (x >> 8) & 0xff;
        }
        p += bytes;
    }
    return out;
}

static NSData *WavHeader(int channels, int rate, int sampleBytes, uint32_t bytes)
{
    NSMutableData *h = [NSMutableData dataWithCapacity:44];
    uint32_t u32;
    uint16_t u16;
    int block = sampleBytes * channels;
    [h appendBytes:"RIFF" length:4];
    u32 = CFSwapInt32HostToLittle(36 + bytes); [h appendBytes:&u32 length:4];
    [h appendBytes:"WAVEfmt " length:8];
    u32 = CFSwapInt32HostToLittle(16); [h appendBytes:&u32 length:4];
    u16 = CFSwapInt16HostToLittle(1); [h appendBytes:&u16 length:2];
    u16 = CFSwapInt16HostToLittle(channels); [h appendBytes:&u16 length:2];
    u32 = CFSwapInt32HostToLittle(rate); [h appendBytes:&u32 length:4];
    u32 = CFSwapInt32HostToLittle(rate * block); [h appendBytes:&u32 length:4];
    u16 = CFSwapInt16HostToLittle(block); [h appendBytes:&u16 length:2];
    u16 = CFSwapInt16HostToLittle(sampleBytes * 8); [h appendBytes:&u16 length:2];
    [h appendBytes:"data" length:4];
    u32 = CFSwapInt32HostToLittle(bytes); [h appendBytes:&u32 length:4];
    return h;
}

static NSDictionary *AacSettings(double rate, int channels)
{
    return @{AVFormatIDKey: @(kAudioFormatMPEG4AAC), AVSampleRateKey: @(rate), AVNumberOfChannelsKey: @(channels),
             AVEncoderBitRateKey: @(96000 * channels)};
}

static NSString *AdtsOf(NSString *path)
{
    return [path.stringByDeletingPathExtension stringByAppendingPathExtension:@"aac"];
}

// (recover: the length in seconds, below 0 not readable)
static double RecoverWav(NSString *path)
{
    unsigned long long size = [[NSFileManager.defaultManager attributesOfItemAtPath:path error:nil] fileSize];
    if (size <= 44) {
        return 0;
    }
    NSFileHandle *file = [NSFileHandle fileHandleForUpdatingAtPath:path];
    NSData *head = [file readDataOfLength:44];
    const uint8_t *h = head.bytes;
    if (head.length < 44 || memcmp(h, "RIFF", 4)) {
        [file closeFile];
        return -1;
    }
    int channels = h[22] | (h[23] << 8);
    int rate = h[24] | (h[25] << 8) | (h[26] << 16) | (h[27] << 24);
    int block = h[32] | (h[33] << 8);
    if (channels < 1 || rate < 1 || block < 1) {
        [file closeFile];
        return -1;
    }
    unsigned long long frames = (size - 44) / block;
    [file truncateFileAtOffset:44 + frames * block];
    [file seekToFileOffset:0];
    [file writeData:WavHeader(channels, rate, block / channels, (uint32_t)(frames * block))];
    [file closeFile];
    return (double)frames / rate;
}

static double RecoverAac(NSString *path, NSError **error)
{
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *safe = AdtsOf(path);
    BOOL kept = [files fileExistsAtPath:safe];
    if (!kept && ![files fileExistsAtPath:path]) {
        return 0;
    }
    if (kept && [[files attributesOfItemAtPath:safe error:nil] fileSize] == 0) {
        return 0;
    }
    AVAudioFile *input = [[AVAudioFile alloc] initForReading:[NSURL fileURLWithPath:kept ? safe : path] error:error];
    if (!input) {
        return -1;
    }
    double rate = input.fileFormat.sampleRate;
    if (!kept) {
        return input.length / rate;     // (closed as it should)
    }
    NSString *temporary = [path.stringByDeletingPathExtension stringByAppendingString:@"-recovered.m4a"];
    [files removeItemAtPath:temporary error:nil];
    AVAudioFile *output = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:temporary]
                                                     settings:AacSettings(rate, (int)input.fileFormat.channelCount)
                                                 commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:error];
    if (!output) {
        return -1;
    }
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:input.processingFormat frameCapacity:65536];
    long long frames = 0;
    // (its last frame may be cut short: what is before it is good)
    while ([input readIntoBuffer:buffer error:nil] && buffer.frameLength) {
        if (![output writeFromBuffer:buffer error:error]) {
            return -1;
        }
        frames += buffer.frameLength;
    }
    output = nil;
    input = nil;
    if (!frames) {
        return 0;
    }
    [files removeItemAtPath:path error:nil];
    if (![files moveItemAtPath:temporary toPath:path error:error]) {
        return -1;
    }
    [files removeItemAtPath:safe error:nil];
    return frames / rate;
}

@interface AGNoiseMeter : RCTEventEmitter <RCTBridgeModule, AVAudioPlayerDelegate, CLLocationManagerDelegate>
@end

@implementation AGNoiseMeter {
    dispatch_queue_t _queue;
    BOOL _observed;
    BOOL _observing;            // the session's notifications

    // ids for JavaScript (numbers, as Android's): a port, a data source, an output, by a key of ours
    NSMutableDictionary<NSString *, NSNumber *> *_ids;
    NSMutableDictionary<NSNumber *, NSString *> *_keys;
    int _nextId;

    // the session as it was before the Recorder took it (given back at stop)
    NSString *_wasCategory;
    NSString *_wasMode;
    AVAudioSessionCategoryOptions _wasOptions;

    // measuring
    BOOL _measuring;            // start'ed (the engine may be down a moment: an interruption, a route change)
    int _inputId;
    NSDictionary *_options;
    AVAudioEngine *_engine;
    AVAudioSinkNode *_sink;
    AVAudioUnitEQ *_lowCut;
    AVAudioMixerNode *_monitorMixer;
    Ring *_ring;
    NSThread *_thread;
    atomic_bool _running;
    dispatch_semaphore_t _finished;
    int _rate;
    int _channels;

    // monitor
    int _monitorId;             // the output monitored on (an outputs() id), -1: none
    float _monitorVolume;

    // recording (the reader's thread and JavaScript's queue: @synchronized(self))
    FILE *_wav;
    AVAudioFile *_aac;
    AVAudioFormat *_aacFormat;
    AVAudioFile *_adts;         // the same as ADTS, whole at any moment, until the .m4a is closed
    NSString *_adtsPath;
    long long _checked;         // samples a channel at the last checkpoint
    int _sampleBytes;
    long long _written;         // samples a channel
    float *_preroll;            // the last PREROLL seconds measured, interleaved, a ring
    size_t _prerollSize;
    size_t _prerollAt;
    size_t _prerollFilled;

    // playing back
    AVAudioPlayer *_player;

    // where a recording is made (the main thread)
    CLLocationManager *_places;
    NSMutableArray<RCTPromiseResolveBlock> *_askedPlace;
    RCTPromiseResolveBlock _askedPermission;

    NSString *_playing;
}

RCT_EXPORT_MODULE(NoiseMeter)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (instancetype)init
{
    if ((self = [super init])) {
        _queue = dispatch_queue_create("com.agprojects.cutemusic.noisemeter", DISPATCH_QUEUE_SERIAL);
        _ids = [NSMutableDictionary new];
        _keys = [NSMutableDictionary new];
        _nextId = 1;
        _monitorId = -1;
        _monitorVolume = 1;
        _sampleBytes = 2;
        atomic_init(&_running, false);
    }
    return self;
}

- (dispatch_queue_t)methodQueue
{
    return _queue;
}

- (NSArray<NSString *> *)supportedEvents
{
    return @[@"NoiseMeterLevels", @"NoiseMeterInputs", @"NoiseMeterPlayback"];
}

- (void)startObserving
{
    _observed = YES;
}

- (void)stopObserving
{
    _observed = NO;
}

- (void)emit:(NSString *)name body:(NSDictionary *)body
{
    if (_observed) {
        [self sendEventWithName:name body:body];
    }
}

static void Log(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);
static void Log(NSString *format, ...)
{
    va_list args;
    va_start(args, format);
    NSLog(@"[NoiseMeter] %@", [[NSString alloc] initWithFormat:format arguments:args]);
    va_end(args);
}

- (NSNumber *)idOf:(NSString *)key
{
    NSNumber *ident = _ids[key];
    if (!ident) {
        ident = @(_nextId++);
        _ids[key] = ident;
        _keys[ident] = key;
    }
    return ident;
}

// Inputs

// "iPhone" or "iPad" (the hardware's model, not UIKit's: any thread)
static NSString *Device(void)
{
    static NSString *name;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        struct utsname system;
        uname(&system);
        name = strncmp(system.machine, "iPad", 4) == 0 ? @"iPad" : @"iPhone";
    });
    return name;
}

static AVAudioSessionPortDescription *BuiltIn(void)
{
    for (AVAudioSessionPortDescription *port in AVAudioSession.sharedInstance.availableInputs) {
        if ([port.portType isEqualToString:AVAudioSessionPortBuiltInMic]) {
            return port;
        }
    }
    return nil;
}

static BOOL HasStereo(AVAudioSessionDataSourceDescription *source)
{
    return [source.supportedPolarPatterns containsObject:AVAudioSessionPolarPatternStereo];
}

- (NSString *)labelOf:(AVAudioSessionPortDescription *)port
{
    NSString *type = port.portType;
    if ([type isEqualToString:AVAudioSessionPortBuiltInMic]) {
        return [NSString stringWithFormat:@"%@ microphone", Device()];
    } else if ([type isEqualToString:AVAudioSessionPortHeadsetMic]) {
        return @"Headset microphone";
    } else if ([type isEqualToString:AVAudioSessionPortBluetoothHFP]) {
        return [NSString stringWithFormat:@"Bluetooth: %@", port.portName ?: @"headset"];
    } else if ([type isEqualToString:AVAudioSessionPortUSBAudio]) {
        return [NSString stringWithFormat:@"USB: %@", port.portName ?: @"microphone"];
    } else if ([type isEqualToString:AVAudioSessionPortLineIn]) {
        return @"Line in";
    }
    return port.portName ?: @"Input";
}

static NSString *KindOf(AVAudioSessionPortDescription *port)
{
    NSString *type = port.portType;
    if ([type isEqualToString:AVAudioSessionPortBuiltInMic]) {
        return @"phone";
    }
    if ([type isEqualToString:AVAudioSessionPortHeadsetMic] || [type isEqualToString:AVAudioSessionPortBluetoothHFP]) {
        return @"headset";
    }
    return @"mic";
}

- (NSArray *)inputList
{
    NSMutableArray *list = [NSMutableArray array];
    NSMutableSet *seen = [NSMutableSet set];
    AVAudioSessionPortDescription *builtIn = BuiltIn();
    if (builtIn) {
        BOOL stereo = NO;
        for (AVAudioSessionDataSourceDescription *source in builtIn.dataSources) {
            stereo = stereo || HasStereo(source);
        }
        if (stereo) {
            [list addObject:@{@"id": @(BOTH), @"name": [NSString stringWithFormat:@"Both %@ microphones", Device()],
                              @"kind": @"phone", @"channels": @2}];
        }
        if (builtIn.dataSources.count) {
            // where it is on the device, as iOS tells it ("Bottom", "Front", "Back"): "Bottom microphone"
            for (AVAudioSessionDataSourceDescription *source in builtIn.dataSources) {
                NSString *name = [NSString stringWithFormat:@"%@ microphone", source.dataSourceName.capitalizedString];
                [seen addObject:name];
                [list addObject:@{@"id": [self idOf:[NSString stringWithFormat:@"source:%@", source.dataSourceID]],
                                  @"name": name, @"kind": @"phone", @"channels": HasStereo(source) ? @2 : @1}];
            }
        } else {
            [list addObject:@{@"id": [self idOf:[@"port:" stringByAppendingString:builtIn.UID]],
                              @"name": [self labelOf:builtIn], @"kind": @"phone", @"channels": @(builtIn.channels.count ?: 1)}];
        }
    }
    for (AVAudioSessionPortDescription *port in AVAudioSession.sharedInstance.availableInputs) {
        if ([port.portType isEqualToString:AVAudioSessionPortBuiltInMic]) {
            continue;
        }
        NSString *name = [self labelOf:port];
        NSNumber *ident = [self idOf:[@"port:" stringByAppendingString:port.UID]];
        if ([seen containsObject:name]) {
            name = [NSString stringWithFormat:@"%@ %@", name, ident];
        }
        [seen addObject:name];
        [list addObject:@{@"id": ident, @"name": name, @"kind": KindOf(port), @"channels": @(port.channels.count ?: 1)}];
    }
    return list;
}

// Outputs the input may be monitored on: headphones (never the speaker or the receiver: the microphone would howl)

static NSString *OutputLabel(AVAudioSessionPortDescription *port)
{
    NSString *type = port.portType;
    if ([type isEqualToString:AVAudioSessionPortHeadphones]) {
        return @"Wired headphones";
    } else if ([type isEqualToString:AVAudioSessionPortBluetoothA2DP] || [type isEqualToString:AVAudioSessionPortBluetoothLE] ||
               [type isEqualToString:AVAudioSessionPortBluetoothHFP]) {
        return [NSString stringWithFormat:@"Bluetooth: %@", port.portName ?: @"headphones"];
    } else if ([type isEqualToString:AVAudioSessionPortUSBAudio]) {
        return [NSString stringWithFormat:@"USB: %@", port.portName ?: @"headphones"];
    } else if ([type isEqualToString:AVAudioSessionPortLineOut]) {
        return @"Line out";
    }
    return nil;
}

static BOOL Delayed(AVAudioSessionPortDescription *port)
{
    return [port.portType isEqualToString:AVAudioSessionPortBluetoothA2DP] || [port.portType isEqualToString:AVAudioSessionPortBluetoothLE];
}

- (NSArray *)outputList
{
    NSMutableArray *list = [NSMutableArray array];
    for (AVAudioSessionPortDescription *port in AVAudioSession.sharedInstance.currentRoute.outputs) {
        NSString *name = OutputLabel(port);
        if (name) {
            [list addObject:@{@"id": [self idOf:[@"out:" stringByAppendingString:port.UID]], @"name": name,
                              @"delayed": @(Delayed(port))}];
        }
    }
    return list;
}

RCT_EXPORT_METHOD(inputs:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self observeSession];
    resolve([self inputList]);
}

RCT_EXPORT_METHOD(outputs:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self observeSession];
    resolve([self outputList]);
}

- (void)observeSession
{
    if (_observing) {
        return;
    }
    _observing = YES;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(routeChanged:) name:AVAudioSessionRouteChangeNotification object:nil];
    [center addObserver:self selector:@selector(interrupted:) name:AVAudioSessionInterruptionNotification object:nil];
    [center addObserver:self selector:@selector(reset:) name:AVAudioSessionMediaServicesWereResetNotification object:nil];
    [center addObserver:self selector:@selector(foreground:) name:UIApplicationDidBecomeActiveNotification object:nil];
}

// Back in front: measuring again if it could not from the background (iOS refuses the microphone to an app in the
// background that does not have it running: after a call, say); a recording goes on from here
- (void)foreground:(NSNotification *)note
{
    dispatch_async(_queue, ^{
        if (self->_measuring && !self->_engine) {
            Log(@"in front again: measuring again");
            [self restart];
        }
    });
}

- (void)routeChanged:(NSNotification *)note
{
    dispatch_async(_queue, ^{
        [self applyMonitor];
        [self emit:@"NoiseMeterInputs" body:@{@"inputs": [self inputList], @"outputs": [self outputList]}];
    });
}

- (void)interrupted:(NSNotification *)note
{
    NSUInteger type = [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    dispatch_async(_queue, ^{
        BOOL recording;
        @synchronized(self) {
            recording = self->_wav || self->_aac;
        }
        if (type == AVAudioSessionInterruptionTypeBegan) {
            Log(@"interrupted (a call?)%@", recording ? @": the recording waits (nothing written meanwhile)" : @"");
        } else if (self->_measuring) {
            Log(@"interruption ended: measuring again");
            [self restart];
        }
    });
}

- (void)reset:(NSNotification *)note
{
    dispatch_async(_queue, ^{
        if (self->_measuring) {
            Log(@"media services reset: measuring again");
            [self restart];
        }
    });
}

- (void)configurationChanged:(NSNotification *)note
{
    dispatch_async(_queue, ^{
        if (self->_measuring && note.object == self->_engine) {
            Log(@"the engine's configuration changed (a route, a rate): measuring again");
            [self restart];
        }
    });
}

// Monitor

// what is measured played on the output id (outputs()), -1: not; at volume (0 to 1)
RCT_EXPORT_METHOD(monitor:(double)ident volume:(double)volume)
{
    _monitorVolume = MAX(0.0f, MIN(1.0f, (float)volume));
    if (_monitorId != (int)ident) {
        _monitorId = (int)ident;
        Log(@"%@", _monitorId < 0 ? @"monitor off" : [NSString stringWithFormat:@"monitor on output %d", _monitorId]);
    }
    [self applyMonitor];
}

// heard only on the output chosen, while it is the route's (iOS's choice, not ours): never on the speaker
- (void)applyMonitor
{
    if (!_monitorMixer) {
        return;
    }
    BOOL on = NO;
    if (_monitorId >= 0) {
        for (NSDictionary *output in [self outputList]) {
            on = on || [output[@"id"] intValue] == _monitorId;
        }
    }
    _monitorMixer.outputVolume = on ? _monitorVolume : 0;
}

// Measuring

static BOOL MicrophoneAllowed(void)
{
    AVAudioSession *session = AVAudioSession.sharedInstance;
    if (session.recordPermission == AVAudioSessionRecordPermissionGranted) {
        return YES;
    }
    if (session.recordPermission == AVAudioSessionRecordPermissionDenied) {
        return NO;
    }
    __block BOOL granted = NO;
    dispatch_semaphore_t answered = dispatch_semaphore_create(0);
    [session requestRecordPermission:^(BOOL allowed) {
        granted = allowed;
        dispatch_semaphore_signal(answered);
    }];
    dispatch_semaphore_wait(answered, DISPATCH_TIME_FOREVER);
    return granted;
}

// id: an input's (inputs()), -1: the system's choice; options: profile, stereo, lowCut
RCT_EXPORT_METHOD(start:(double)ident options:(NSDictionary *)options resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    [self halt];
    [self observeSession];
    if (!MicrophoneAllowed()) {
        reject(@"permission", @"No microphone permission (Settings → AG CuteMusic → Microphone)", nil);
        return;
    }
    AVAudioSession *session = AVAudioSession.sharedInstance;
    if (!_wasCategory) {
        _wasCategory = session.category;
        _wasMode = session.mode;
        _wasOptions = session.categoryOptions;
    }
    _inputId = (int)ident;
    _options = options ?: @{};
    NSError *error;
    NSDictionary *started = [self begin:&error];
    if (!started) {
        [self giveBack];
        reject(@"unavailable", error.localizedDescription ?: @"the microphone cannot be opened", error);
        return;
    }
    @synchronized(self) {
        free(_preroll);
        _prerollSize = (size_t)(PREROLL * _rate) * _channels;
        _preroll = calloc(_prerollSize, sizeof(float));
        _prerollAt = 0;
        _prerollFilled = 0;
    }
    _measuring = YES;
    resolve(started);
}

RCT_EXPORT_METHOD(stop)
{
    [self halt];
}

- (void)halt
{
    [self finishRecording];
    _measuring = NO;
    [self end];
    [self giveBack];
}

// The session as it was (the music player's)
- (void)giveBack
{
    if (!_wasCategory) {
        return;
    }
    NSError *error;
    if (![AVAudioSession.sharedInstance setCategory:_wasCategory mode:_wasMode options:_wasOptions error:&error]) {
        Log(@"the session not given back: %@", error.localizedDescription);
    }
    _wasCategory = nil;
}

// The engine stopped and made again (an interruption, a route or rate change): what is recorded goes on when it
// can (the same rate and channels), else is closed there
- (void)restart
{
    int rate = _rate, channels = _channels;
    [self end];
    NSError *error;
    if (![self begin:&error]) {
        // (in the background iOS may refuse the microphone: again when the app is in front, foreground:)
        Log(@"not measuring again: %@ (tried again once the app is in front)", error.localizedDescription);
        return;
    }
    if (rate != _rate || channels != _channels) {
        Log(@"now %d Hz, %d channel(s) (was %d Hz, %d): the recording closed there", _rate, _channels, rate, channels);
        [self finishRecording];
        @synchronized(self) {
            free(_preroll);
            _prerollSize = (size_t)(PREROLL * _rate) * _channels;
            _preroll = calloc(_prerollSize, sizeof(float));
            _prerollAt = 0;
            _prerollFilled = 0;
        }
    }
}

// The session set as the profile and the input want, the engine made and started, the reader running
- (NSDictionary *)begin:(NSError **)error
{
    AVAudioSession *session = AVAudioSession.sharedInstance;
    NSString *profile = [_options[@"profile"] isKindOfClass:NSString.class] ? _options[@"profile"] : @"loudest";
    BOOL both = _inputId == BOTH;
    BOOL stereo = both || [_options[@"stereo"] boolValue];
    BOOL lowCut = [_options[@"lowCut"] boolValue];
    BOOL voice = [profile isEqualToString:@"voice"];

    // the input chosen: a port, or one of the built-in microphones (a data source)
    NSString *key = _keys[@(_inputId)];
    AVAudioSessionPortDescription *port = nil;
    AVAudioSessionDataSourceDescription *source = nil;
    AVAudioSessionPortDescription *builtIn = BuiltIn();
    if (both) {
        port = builtIn;
        for (AVAudioSessionDataSourceDescription *s in builtIn.dataSources) {
            if (HasStereo(s) && (!source || [s.orientation isEqualToString:AVAudioSessionOrientationBottom])) {
                source = s;
            }
        }
    } else if ([key hasPrefix:@"source:"]) {
        port = builtIn;
        for (AVAudioSessionDataSourceDescription *s in builtIn.dataSources) {
            if ([[NSString stringWithFormat:@"source:%@", s.dataSourceID] isEqualToString:key]) {
                source = s;
            }
        }
    } else if ([key hasPrefix:@"port:"]) {
        for (AVAudioSessionPortDescription *p in session.availableInputs) {
            if ([[@"port:" stringByAppendingString:p.UID] isEqualToString:key]) {
                port = p;
            }
        }
    }
    BOOL bluetooth = [port.portType isEqualToString:AVAudioSessionPortBluetoothHFP];
    // (a Bluetooth headset's microphone asked for only when chosen: allowed, iOS takes it for the music too, in HFP)
    AVAudioSessionCategoryOptions options = AVAudioSessionCategoryOptionDefaultToSpeaker |
        (bluetooth ? AVAudioSessionCategoryOptionAllowBluetooth : AVAudioSessionCategoryOptionAllowBluetoothA2DP);
    if (![session setCategory:AVAudioSessionCategoryPlayAndRecord
                         mode:voice ? AVAudioSessionModeDefault : AVAudioSessionModeMeasurement
                      options:options error:error]) {
        return nil;
    }
    [session setPreferredSampleRate:48000 error:nil];
    [session setPreferredIOBufferDuration:0.005 error:nil];
    if (![session setActive:YES error:error]) {
        return nil;
    }
    [session setPreferredInput:port error:nil];     // (nil: the system's choice)
    if (source) {
        NSString *pattern = stereo && HasStereo(source) ? AVAudioSessionPolarPatternStereo
            : [source.supportedPolarPatterns containsObject:AVAudioSessionPolarPatternOmnidirectional]
            ? AVAudioSessionPolarPatternOmnidirectional : nil;
        if (pattern) {
            [source setPreferredPolarPattern:pattern error:nil];
        }
        [builtIn setPreferredDataSource:source error:nil];
        if (@available(iOS 14.0, *)) {
            if ([pattern isEqualToString:AVAudioSessionPolarPatternStereo]) {
                [session setPreferredInputOrientation:AVAudioStereoOrientationPortrait error:nil];
            }
        }
    }
    if (stereo && session.maximumInputNumberOfChannels >= 2) {
        [session setPreferredInputNumberOfChannels:2 error:nil];
    } else {
        [session setPreferredInputNumberOfChannels:1 error:nil];
    }

    AVAudioEngine *engine = [AVAudioEngine new];
    AVAudioInputNode *input = engine.inputNode;
    // (what the input node gives its connections: what the sink gets; the hardware's, inputFormatForBus, may differ)
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (format.channelCount == 0 || format.sampleRate <= 0) {
        if (error) {
            *error = [NSError errorWithDomain:@"NoiseMeter" code:1
                                     userInfo:@{NSLocalizedDescriptionKey: @"the microphone cannot be opened"}];
        }
        return nil;
    }
    int rate = (int)format.sampleRate;
    int hardware = (int)format.channelCount;
    int channels = stereo && hardware >= 2 ? 2 : 1;

    Ring *ring = calloc(1, sizeof(Ring));
    ring->capacity = (size_t)(RING_SECONDS * rate) * channels;
    ring->data = calloc(ring->capacity, sizeof(float));
    ring->channels = channels;
    atomic_init(&ring->head, 0);
    atomic_init(&ring->tail, 0);
    atomic_init(&ring->dropped, 0);
    atomic_init(&ring->layout, 0);

    // the sink: the samples into the ring, nothing else (the audio thread)
    AVAudioSinkNode *sink = [[AVAudioSinkNode alloc] initWithReceiverBlock:^OSStatus(const AudioTimeStamp *time,
                                                                                    AVAudioFrameCount frames,
                                                                                    const AudioBufferList *data) {
        size_t head = atomic_load_explicit(&ring->head, memory_order_relaxed);
        size_t tail = atomic_load_explicit(&ring->tail, memory_order_acquire);
        if (!data || data->mNumberBuffers == 0 || !data->mBuffers[0].mData) {
            return noErr;
        }
        // the layout as given (not as guessed from the format): a buffer a channel, or one interleaved buffer
        UInt32 buffers = data->mNumberBuffers;
        UInt32 stride = buffers > 1 ? 1 : MAX(1u, data->mBuffers[0].mNumberChannels);
        UInt32 given = data->mBuffers[0].mDataByteSize / (UInt32)(sizeof(float) * stride);
        if (buffers > 1 && data->mBuffers[1].mData) {
            given = MIN(given, data->mBuffers[1].mDataByteSize / (UInt32)sizeof(float));
        }
        frames = MIN(frames, given);
        BOOL two = buffers > 1 ? data->mBuffers[1].mData != NULL : stride > 1;
        atomic_store_explicit(&ring->layout, (int)(buffers * 100 + data->mBuffers[0].mNumberChannels),
                              memory_order_relaxed);
        size_t count = (size_t)frames * ring->channels;
        if (ring->capacity - (head - tail) < count) {
            atomic_fetch_add_explicit(&ring->dropped, count, memory_order_relaxed);
            return noErr;
        }
        const float *first = data->mBuffers[0].mData;
        const float *second = buffers > 1 ? data->mBuffers[1].mData : NULL;
        for (AVAudioFrameCount f = 0; f < frames; f++) {
            float left = first[f * stride];
            float right = !two ? left : second ? second[f] : first[f * stride + 1];
            if (ring->channels == 2) {
                ring->data[(head + f * 2) % ring->capacity] = left;
                ring->data[(head + f * 2 + 1) % ring->capacity] = right;
            } else {
                ring->data[(head + f) % ring->capacity] = two ? (left + right) / 2 : left;
            }
        }
        atomic_store_explicit(&ring->head, head + count, memory_order_release);
        return noErr;
    }];
    // the monitor: the input through the low cut to the output (silent unless on headphones: applyMonitor)
    AVAudioUnitEQ *eq = [[AVAudioUnitEQ alloc] initWithNumberOfBands:1];
    eq.bands[0].filterType = AVAudioUnitEQFilterTypeHighPass;
    eq.bands[0].frequency = LOW_CUT;
    eq.bands[0].bypass = NO;
    eq.bypass = !lowCut;
    AVAudioMixerNode *mixer = [AVAudioMixerNode new];
    mixer.outputVolume = 0;
    [engine attachNode:sink];
    [engine attachNode:eq];
    [engine attachNode:mixer];
    [engine connect:input
        toConnectionPoints:@[[[AVAudioConnectionPoint alloc] initWithNode:sink bus:0],
                             [[AVAudioConnectionPoint alloc] initWithNode:eq bus:0]]
                   fromBus:0 format:format];
    [engine connect:eq to:mixer format:format];
    [engine connect:mixer to:engine.mainMixerNode format:nil];
    [engine prepare];
    if (![engine startAndReturnError:error]) {
        free(ring->data);
        free(ring);
        return nil;
    }
    _engine = engine;
    _sink = sink;
    _lowCut = eq;
    _monitorMixer = mixer;
    _ring = ring;
    _rate = rate;
    _channels = channels;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(configurationChanged:)
                                               name:AVAudioEngineConfigurationChangeNotification object:engine];
    [self applyMonitor];

    atomic_store(&_running, true);
    _finished = dispatch_semaphore_create(0);
    dispatch_semaphore_t finished = _finished;
    _thread = [[NSThread alloc] initWithBlock:^{
        [self read:ring rate:rate channels:channels lowCut:lowCut];
        dispatch_semaphore_signal(finished);
    }];
    _thread.name = @"NoiseMeter";
    _thread.qualityOfService = NSQualityOfServiceUserInitiated;
    [_thread start];

    // what it measures, as iOS routed it
    AVAudioSessionPortDescription *routed = session.currentRoute.inputs.firstObject;
    NSString *name;
    if (both) {
        name = channels == 2 ? [NSString stringWithFormat:@"Both %@ microphones", Device()]
                             : [NSString stringWithFormat:@"%@ microphone (no stereo here)", Device()];
    } else if ([routed.portType isEqualToString:AVAudioSessionPortBuiltInMic] && routed.selectedDataSource) {
        name = [NSString stringWithFormat:@"%@ microphone", routed.selectedDataSource.dataSourceName.capitalizedString];
    } else {
        name = routed ? [self labelOf:routed] : @"the default input";
    }
    Log(@"measuring %@ at %d Hz, %d channel(s) (the hardware's %d), %@: %@%@, IO buffer %.1f ms", name, rate, channels,
        hardware, profile, voice ? @"processed" : @"measurement mode", lowCut ? @", low cut" : @"",
        session.IOBufferDuration * 1000);
    NSMutableDictionary *answer = [@{@"rate": @(rate), @"channels": @(channels), @"unprocessed": @(!voice),
                                     @"both": @(both), @"name": name} mutableCopy];
    if (!both && routed) {
        answer[@"id"] = [routed.portType isEqualToString:AVAudioSessionPortBuiltInMic] && routed.selectedDataSource
            ? [self idOf:[NSString stringWithFormat:@"source:%@", routed.selectedDataSource.dataSourceID]]
            : [self idOf:[@"port:" stringByAppendingString:routed.UID]];
    }
    return answer;
}

// The engine and the reader stopped (what is recorded is not closed: stop and restart do it)
- (void)end
{
    if (!_engine) {
        return;
    }
    [NSNotificationCenter.defaultCenter removeObserver:self name:AVAudioEngineConfigurationChangeNotification object:_engine];
    [_engine stop];
    atomic_store(&_running, false);
    if (_finished) {
        dispatch_semaphore_wait(_finished, dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC));
    }
    size_t dropped = atomic_load(&_ring->dropped);
    if (dropped) {
        Log(@"%zu samples dropped (the reader late)", dropped);
    }
    free(_ring->data);
    free(_ring);
    _ring = NULL;
    _engine = nil;
    _sink = nil;
    _lowCut = nil;
    _monitorMixer = nil;
    _thread = nil;
    _finished = nil;
}

// A high-pass biquad (RBJ), one state a channel
typedef struct {
    double b0, b1, b2, a1, a2;
    double x1[2], x2[2], y1[2], y2[2];
} HighPass;

static void HighPassInit(HighPass *h, int rate, double frequency)
{
    memset(h, 0, sizeof(*h));
    double w = 2 * M_PI * frequency / rate;
    double alpha = sin(w) / (2 * sqrt(0.5));
    double a0 = 1 + alpha;
    h->b0 = (1 + cos(w)) / 2 / a0;
    h->b1 = -(1 + cos(w)) / a0;
    h->b2 = h->b0;
    h->a1 = -2 * cos(w) / a0;
    h->a2 = (1 - alpha) / a0;
}

static double HighPassApply(HighPass *h, double x, int c)
{
    double y = h->b0 * x + h->b1 * h->x1[c] + h->b2 * h->x2[c] - h->a1 * h->y1[c] - h->a2 * h->y2[c];
    h->x2[c] = h->x1[c]; h->x1[c] = x;
    h->y2[c] = h->y1[c]; h->y1[c] = y;
    return y;
}

// The reader (its own thread): from the ring a level frame (25 ms) at a time, as NoiseMeter.kt's loop
- (void)read:(Ring *)ring rate:(int)rate channels:(int)channels lowCut:(BOOL)lowCut
{
    int frames = rate / 40;
    float *buffer = calloc((size_t)frames * channels, sizeof(float));
    float *fftRing = calloc(FFT_SIZE, sizeof(float));
    double *window = calloc(FFT_SIZE, sizeof(double));
    double *re = calloc(FFT_SIZE, sizeof(double));
    double *im = calloc(FFT_SIZE, sizeof(double));
    double edges[BANDS + 1];
    for (int i = 0; i < FFT_SIZE; i++) {
        window[i] = 0.5 - 0.5 * cos(2 * M_PI * i / (FFT_SIZE - 1));
    }
    for (int i = 0; i <= BANDS; i++) {
        edges[i] = LOW * pow(HIGH / LOW, (double)i / BANDS);
    }
    double binWidth = (double)rate / FFT_SIZE;
    double norm = 16.0 / (1.5 * (double)FFT_SIZE * FFT_SIZE);     // a full scale sine: 0 dB in its band (Hann)
    HighPass filter;
    HighPassInit(&filter, rate, LOW_CUT);
    int at = 0;
    int accumulated = 0;
    double sums[2] = {0, 0};
    double peak = 0, apart = 0;
    BOOL told = NO;
    while (atomic_load(&_running)) {
        size_t head = atomic_load_explicit(&ring->head, memory_order_acquire);
        size_t tail = atomic_load_explicit(&ring->tail, memory_order_relaxed);
        size_t wanted = (size_t)(frames - accumulated) * channels;
        size_t n = MIN(head - tail, wanted);
        n -= n % channels;
        if (n == 0) {
            usleep(4000);
            continue;
        }
        if (!told) {
            told = YES;
            int layout = atomic_load_explicit(&ring->layout, memory_order_relaxed);
            Log(@"the sink is given %d buffer(s), %d channel(s) in the first; %d kept", layout / 100, layout % 100, channels);
        }
        for (size_t i = 0; i < n; i++) {
            buffer[i] = ring->data[(tail + i) % ring->capacity];
        }
        atomic_store_explicit(&ring->tail, tail + n, memory_order_release);
        int count = (int)(n / channels);
        if (accumulated == 0) {
            sums[0] = sums[1] = 0;
            peak = 0;
            apart = 0;
        }
        for (int i = 0; i < count; i++) {
            double mix = 0;
            for (int c = 0; c < channels; c++) {
                double v = buffer[i * channels + c];
                if (lowCut) {
                    v = HighPassApply(&filter, v, c);
                    buffer[i * channels + c] = (float)v;
                }
                sums[c] += v * v;
                peak = MAX(peak, fabs(v));
                mix += v;
            }
            if (channels == 2) {
                double d = (double)buffer[i * 2] - buffer[i * 2 + 1];
                apart += d * d;
            }
            fftRing[at] = (float)(mix / channels);
            at = (at + 1) % FFT_SIZE;
        }
        [self write:buffer count:(size_t)count * channels];
        accumulated += count;
        if (accumulated < frames) {
            continue;
        }
        int levelCount = accumulated;
        accumulated = 0;
        for (int i = 0; i < FFT_SIZE; i++) {
            re[i] = fftRing[(at + i) % FFT_SIZE] * window[i];
            im[i] = 0;
        }
        FFT(re, im, FFT_SIZE);
        NSMutableArray *bands = [NSMutableArray arrayWithCapacity:BANDS];
        for (int b = 0; b < BANDS; b++) {
            int first = (int)(edges[b] / binWidth);
            int last = MAX(first, (int)(edges[b + 1] / binWidth) - 1);
            double power = 0;
            for (int k = first; k <= MIN(last, FFT_SIZE / 2 - 1); k++) {
                power += re[k] * re[k] + im[k] * im[k];
            }
            [bands addObject:@(DB(power * norm, 10))];
        }
        NSMutableArray *each = [NSMutableArray arrayWithCapacity:channels];
        double total = 0;
        for (int c = 0; c < channels; c++) {
            [each addObject:@(DB(sums[c] / levelCount, 10))];
            total += sums[c] / levelCount;
        }
        NSMutableDictionary *level = [@{@"rms": @(DB(total / channels, 10)), @"channels": each, @"peak": @(DB(peak, 20)),
                                        @"bands": bands, @"low": @(LOW), @"high": @(HIGH)} mutableCopy];
        if (channels == 2) {
            level[@"same"] = @(apart <= 1e-9 * (sums[0] + sums[1]) + 1e-20);
        }
        [self emit:@"NoiseMeterLevels" body:level];
    }
    free(buffer);
    free(fftRing);
    free(window);
    free(re);
    free(im);
}

// Recording

// What is measured from now on into path: format "wav", "wav24" or "aac" (an MP4: .m4a); silent: not on iOS
RCT_EXPORT_METHOD(record:(NSString *)path format:(NSString *)format silent:(BOOL)silent
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [self finishRecording];
    if (!_engine) {
        reject(@"io", @"not measuring", nil);
        return;
    }
    [NSFileManager.defaultManager createDirectoryAtPath:path.stringByDeletingLastPathComponent
                            withIntermediateDirectories:YES attributes:nil error:nil];
    double before = 0;
    @synchronized(self) {
        _written = 0;
        _checked = 0;
        _sampleBytes = [format isEqualToString:@"wav24"] ? 3 : 2;
        if ([format isEqualToString:@"aac"]) {
            NSError *error;
            _aacFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32 sampleRate:_rate
                                                            channels:_channels interleaved:NO];
            _aac = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:path] settings:AacSettings(_rate, _channels)
                                          commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:&error];
            if (!_aac) {
                reject(@"io", [NSString stringWithFormat:@"cannot write %@: %@", path, error.localizedDescription], error);
                return;
            }
            NSMutableDictionary *settings = [AacSettings(_rate, _channels) mutableCopy];
            settings[AVAudioFileTypeKey] = @(kAudioFileAAC_ADTSType);
            _adtsPath = AdtsOf(path);
            _adts = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:_adtsPath] settings:settings
                                           commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:&error];
            if (!_adts) {
                Log(@"not kept as it comes, a crash would lose it: %@", error.localizedDescription);
            }
        } else {
            _wav = fopen(path.fileSystemRepresentation, "wb");
            if (!_wav) {
                reject(@"io", [NSString stringWithFormat:@"cannot write %@", path], nil);
                return;
            }
            NSData *header = WavHeader(_channels, _rate, _sampleBytes, 0);
            fwrite(header.bytes, 1, header.length, _wav);
        }
        // what was heard just before, first
        if (_prerollFilled > 0) {
            float *heard = malloc(_prerollFilled * sizeof(float));
            size_t start = (_prerollAt + _prerollSize - _prerollFilled) % _prerollSize;
            for (size_t i = 0; i < _prerollFilled; i++) {
                heard[i] = _preroll[(start + i) % _prerollSize];
            }
            [self store:heard count:_prerollFilled];
            free(heard);
            before = (double)(_prerollFilled / _channels) / _rate;
        }
        _prerollFilled = 0;
    }
    Log(@"recording %@ (%@), %.1f s heard before", path.lastPathComponent, format, before);
    resolve(@{@"rate": @(_rate), @"channels": @(_channels), @"preroll": @(before)});
}

// The recording closed: its length (s)
RCT_EXPORT_METHOD(stopRecording:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    resolve(@([self finishRecording]));
}

- (double)finishRecording
{
    @synchronized(self) {
        if (!_wav && !_aac) {
            return 0;
        }
        double seconds = _rate ? (double)_written / _rate : 0;
        if (_wav) {
            uint32_t bytes = (uint32_t)(_written * _sampleBytes * _channels);
            NSData *header = WavHeader(_channels, _rate, _sampleBytes, bytes);
            fseek(_wav, 0, SEEK_SET);
            fwrite(header.bytes, 1, header.length, _wav);
            fclose(_wav);
            _wav = NULL;
        }
        _aac = nil;     // (closed: written out as it goes)
        _aacFormat = nil;
        _adts = nil;
        if (_adtsPath) {
            [NSFileManager.defaultManager removeItemAtPath:_adtsPath error:nil];
            _adtsPath = nil;
        }
        Log(@"recording closed: %.1f s", seconds);
        return seconds;
    }
}

// samples (interleaved) into the recording (@synchronized(self) held)
- (void)store:(const float *)samples count:(size_t)count
{
    if (_wav) {
        NSData *pcm = PCM(samples, count, _sampleBytes);
        if (fwrite(pcm.bytes, 1, pcm.length, _wav) != pcm.length) {
            Log(@"recording: write failed (no room?)");
        }
    }
    if (_aac) {
        AVAudioFrameCount frames = (AVAudioFrameCount)(count / _channels);
        AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_aacFormat frameCapacity:frames];
        buffer.frameLength = frames;
        for (AVAudioFrameCount f = 0; f < frames; f++) {
            for (int c = 0; c < _channels; c++) {
                buffer.floatChannelData[c][f] = samples[f * _channels + c];
            }
        }
        NSError *error;
        if (![_aac writeFromBuffer:buffer error:&error]) {
            Log(@"recording: %@", error.localizedDescription);
            _aac = nil;
        }
        if (_adts && ![_adts writeFromBuffer:buffer error:&error]) {
            Log(@"recording, as it comes: %@", error.localizedDescription);
            _adts = nil;
        }
    }
    _written += count / _channels;
    [self checkpoint];
}

// What is recorded so far, good on the storage (@synchronized(self) held; the storage waited for elsewhere)
- (void)checkpoint
{
    if (!_wav || _written - _checked < CHECKPOINT * _rate) {
        return;     // (ADTS: written out as it goes)
    }
    _checked = _written;
    NSData *header = WavHeader(_channels, _rate, _sampleBytes, (uint32_t)(_written * _sampleBytes * _channels));
    fseek(_wav, 0, SEEK_SET);
    fwrite(header.bytes, 1, header.length, _wav);
    fseek(_wav, 0, SEEK_END);
    fflush(_wav);
    int copy = dup(fileno(_wav));
    if (copy >= 0) {
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            fsync(copy);
            close(copy);
        });
    }
}

// A recording the app did not close (a crash) made whole at path: a WAV's header after its real length, an .m4a from
// the ADTS beside it. Its length (s); 0: nothing in it. Rejected: not readable, left as it is
RCT_EXPORT_METHOD(recover:(NSString *)path resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *error;
        double seconds = [path.pathExtension isEqualToString:@"m4a"] ? RecoverAac(path, &error) : RecoverWav(path);
        if (seconds < 0) {
            Log(@"recovering %@: %@", path, error.localizedDescription ?: @"not readable");
            reject(@"recover", [NSString stringWithFormat:@"cannot recover %@", path], error);
            return;
        }
        resolve(@(seconds));
    });
}

// The reader's samples: into the recording, else into the pre-roll (the next recording's start)
- (void)write:(const float *)samples count:(size_t)count
{
    @synchronized(self) {
        if (!_wav && !_aac) {
            for (size_t i = 0; i < count && _prerollSize; i++) {
                _preroll[_prerollAt] = samples[i];
                _prerollAt = (_prerollAt + 1) % _prerollSize;
            }
            _prerollFilled = MIN(_prerollSize, _prerollFilled + count);
            return;
        }
        [self store:samples count:count];
    }
}

// The recording at source without its first trim seconds (the pre-roll left out): a WAV cut, an .m4a encoded again
// from there; source replaced
static BOOL Trim(NSString *source, double trim, NSError **error)
{
    if (trim <= 0) {
        return YES;
    }
    NSString *out = [source stringByAppendingString:@".trimmed"];
    NSFileManager *files = NSFileManager.defaultManager;
    [files removeItemAtPath:out error:nil];
    if ([source.pathExtension.lowercaseString isEqualToString:@"m4a"]) {
        AVAudioFile *input = [[AVAudioFile alloc] initForReading:[NSURL fileURLWithPath:source] error:error];
        if (!input) {
            return NO;
        }
        double rate = input.fileFormat.sampleRate;
        int channels = (int)input.fileFormat.channelCount;
        // (an .m4a by its extension: the output's named so while it is written)
        NSString *temporary = [out stringByAppendingPathExtension:@"m4a"];
        AVAudioFile *output = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:temporary]
                                                         settings:AacSettings(rate, channels)
                                                     commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:error];
        if (!output) {
            return NO;
        }
        input.framePosition = MIN(input.length, (AVAudioFramePosition)(trim * rate));
        AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:input.processingFormat frameCapacity:65536];
        while (input.framePosition < input.length) {
            if (![input readIntoBuffer:buffer error:error] || buffer.frameLength == 0) {
                break;
            }
            if (![output writeFromBuffer:buffer error:error]) {
                return NO;
            }
        }
        output = nil;
        input = nil;
        [files removeItemAtPath:source error:nil];
        return [files moveItemAtPath:temporary toPath:source error:error];
    }
    NSFileHandle *input = [NSFileHandle fileHandleForReadingAtPath:source];
    NSData *head = [input readDataOfLength:44];
    if (head.length < 44) {
        return NO;
    }
    NSMutableData *header = [head mutableCopy];
    const uint8_t *h = header.bytes;
    int channels = h[22] | (h[23] << 8);
    int rate = h[24] | (h[25] << 8) | (h[26] << 16) | (h[27] << 24);
    int block = (h[32] | (h[33] << 8)) ?: 2 * channels;      // 16 or 24 bit
    unsigned long long size = [[files attributesOfItemAtPath:source error:nil] fileSize];
    unsigned long long skip = (unsigned long long)(trim * rate) * block;
    uint32_t data = size > 44 + skip ? (uint32_t)(size - 44 - skip) : 0;
    uint32_t riff = CFSwapInt32HostToLittle(36 + data), length = CFSwapInt32HostToLittle(data);
    [header replaceBytesInRange:NSMakeRange(4, 4) withBytes:&riff];
    [header replaceBytesInRange:NSMakeRange(40, 4) withBytes:&length];
    [files createFileAtPath:out contents:header attributes:nil];
    NSFileHandle *output = [NSFileHandle fileHandleForWritingAtPath:out];
    [output seekToEndOfFile];
    [input seekToFileOffset:44 + skip];
    while (YES) {
        @autoreleasepool {
            NSData *chunk = [input readDataOfLength:256 * 1024];
            if (!chunk.length) {
                break;
            }
            [output writeData:chunk];
        }
    }
    [output closeFile];
    [input closeFile];
    [files removeItemAtPath:source error:nil];
    return [files moveItemAtPath:out toPath:source error:error];
}

// The recording at source (without its first trim seconds: 0, all of it) moved into the app's own folder, as name
// (with its extension) in Recordings/ (" 2" added when taken). Its id (0: no media index on iOS) and path (as
// AGMediaLibrary.m's rows give it: from the app's folder)
RCT_EXPORT_METHOD(publish:(NSString *)source name:(NSString *)name trimmed:(double)trimmed
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *error;
        if (!Trim(source, trimmed, &error)) {
            Log(@"trimming %@: %@", name, error.localizedDescription);
        }
        NSFileManager *files = NSFileManager.defaultManager;
        NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
        NSString *folder = [documents stringByAppendingPathComponent:@"Recordings"];
        [files createDirectoryAtPath:folder withIntermediateDirectories:YES attributes:nil error:nil];
        NSString *shown = name;
        for (int n = 2; [files fileExistsAtPath:[folder stringByAppendingPathComponent:shown]]; n++) {
            shown = [NSString stringWithFormat:@"%@ %d.%@", name.stringByDeletingPathExtension, n, name.pathExtension];
        }
        if (![files moveItemAtPath:source toPath:[folder stringByAppendingPathComponent:shown] error:&error]) {
            Log(@"publishing %@: %@", name, error.localizedDescription);
            reject(@"publish", [NSString stringWithFormat:@"cannot save %@: %@", name, error.localizedDescription], error);
            return;
        }
        resolve(@{@"id": @0, @"path": [@"Recordings/" stringByAppendingString:shown]});
    });
}

// Where the device is (a recording's place): null when not known, or not allowed. The permission first, when the user
// was not asked yet (locationPermission)
- (CLLocationManager *)places
{
    if (!_places) {
        _places = [CLLocationManager new];
        _places.delegate = self;
        _places.desiredAccuracy = kCLLocationAccuracyNearestTenMeters;
        _askedPlace = [NSMutableArray new];
    }
    return _places;
}

- (BOOL)placesAllowed
{
    CLAuthorizationStatus status = self.places.authorizationStatus;
    return status == kCLAuthorizationStatusAuthorizedWhenInUse || status == kCLAuthorizationStatusAuthorizedAlways;
}

RCT_EXPORT_METHOD(locationPermission:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.places.authorizationStatus != kCLAuthorizationStatusNotDetermined || self->_askedPermission) {
            resolve(@([self placesAllowed]));
            return;
        }
        self->_askedPermission = resolve;
        [self.places requestWhenInUseAuthorization];
    });
}

- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager
{
    if (_askedPermission && manager.authorizationStatus != kCLAuthorizationStatusNotDetermined) {
        _askedPermission(@([self placesAllowed]));
        _askedPermission = nil;
    }
}

RCT_EXPORT_METHOD(location:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![self placesAllowed]) {
            resolve([NSNull null]);
            return;
        }
        [self->_askedPlace addObject:resolve];
        [self.places requestLocation];
    });
}

- (void)placed:(id)place
{
    NSArray<RCTPromiseResolveBlock> *asked = [_askedPlace copy];
    [_askedPlace removeAllObjects];
    for (RCTPromiseResolveBlock resolve in asked) {
        resolve(place);
    }
}

- (void)locationManager:(CLLocationManager *)manager didUpdateLocations:(NSArray<CLLocation *> *)locations
{
    CLLocation *at = locations.lastObject;
    if (!at || at.horizontalAccuracy < 0) {
        [self placed:[NSNull null]];
        return;
    }
    NSMutableDictionary *place = [@{@"latitude": @(at.coordinate.latitude), @"longitude": @(at.coordinate.longitude),
                                    @"accuracy": @(at.horizontalAccuracy)} mutableCopy];
    if (at.verticalAccuracy > 0) {
        place[@"altitude"] = @(at.altitude);
    }
    [self placed:place];
}

- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error
{
    Log(@"no location: %@", error.localizedDescription);
    [self placed:[NSNull null]];
}

// Free room where recordings are made (bytes)
RCT_EXPORT_METHOD(freeSpace:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    NSURL *home = [NSURL fileURLWithPath:NSHomeDirectory()];
    NSNumber *room = [home resourceValuesForKeys:@[NSURLVolumeAvailableCapacityForImportantUsageKey]
                                           error:nil][NSURLVolumeAvailableCapacityForImportantUsageKey];
    resolve(room ?: @0);
}

// Playing back

// path: a file
RCT_EXPORT_METHOD(play:(NSString *)path from:(double)from resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        NSString *file = [path hasPrefix:@"file://"] ? [NSURL URLWithString:path].path : path;
        if (!self->_player || ![self->_playing isEqualToString:file]) {
            [self->_player stop];
            NSError *error;
            AVAudioSession *session = AVAudioSession.sharedInstance;
            if (!self->_engine && ![session.category isEqualToString:AVAudioSessionCategoryPlayback]) {
                [session setCategory:AVAudioSessionCategoryPlayback error:nil];
            }
            [session setActive:YES error:nil];
            self->_player = [[AVAudioPlayer alloc] initWithContentsOfURL:[NSURL fileURLWithPath:file] error:&error];
            if (!self->_player) {
                self->_playing = nil;
                reject(@"play", [NSString stringWithFormat:@"cannot play %@: %@", file, error.localizedDescription], error);
                return;
            }
            self->_player.delegate = self;
            [self->_player prepareToPlay];
            self->_playing = file;
        }
        self->_player.currentTime = MAX(0, MIN(from, self->_player.duration));
        [self->_player play];
        resolve(@(self->_player.duration));
    });
}

- (void)audioPlayerDidFinishPlaying:(AVAudioPlayer *)player successfully:(BOOL)flag
{
    [self emit:@"NoiseMeterPlayback" body:@{@"state": @"ended"}];
}

RCT_EXPORT_METHOD(pause)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        [self->_player pause];
    });
}

RCT_EXPORT_METHOD(stopPlayback)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        [self->_player stop];
        self->_player = nil;
        self->_playing = nil;
    });
}

// (s) where the playback is, -1 not playing
RCT_EXPORT_METHOD(position:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        resolve(@(self->_player.isPlaying ? self->_player.currentTime : -1));
    });
}

// (on the module's queue)
- (void)invalidate
{
    [self halt];
    dispatch_async(dispatch_get_main_queue(), ^{
        [self->_player stop];
        self->_player = nil;
    });
    [NSNotificationCenter.defaultCenter removeObserver:self];
    free(_preroll);
    _preroll = NULL;
    [super invalidate];
}

@end
