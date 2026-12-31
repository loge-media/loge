// Contents/MacOS/Loge: Loge Desktop's window on macOS. It starts Loge (src/desktop/main.ts "start --window"), shows the
// panel and the player in WebKit, the engine Safari uses, and ends Loge when it quits. Their pages draw the bar at the top
// of the window themselves, Watch | Settings included (web/src/lib/window-bar.ts); the window only puts its three buttons
// on it. With arguments (`Loge start|stop|status …`) it is the command line instead and
// becomes the Node in the app. A copy of it is also the update's hand (`Loge exchange A B`, src/desktop/update/program.ts).
//
// A program and not a script, because macOS decides by the main program's architecture whether an app needs Rosetta.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <libgen.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <unistd.h>

static char contents[PATH_MAX];

static NSString *resource(NSString *path) {
  return [[NSString stringWithUTF8String:contents] stringByAppendingPathComponent:[@"Resources" stringByAppendingPathComponent:path]];
}

/** Node with the launcher, in this process (the command line) or as a child (the window). */
static int cli(int argc, char **argv) {
  NSString *node = resource(@"runtime/node"), *script = resource(@"app/src/desktop/main.ts");
  unsetenv("NODE_OPTIONS");
  unsetenv("NODE_PATH");
  setenv("NODE_ENV", "production", 1);
  char **args = calloc(argc + 3, sizeof *args);
  if (!args) return 71;
  int n = 0;
  args[n++] = (char *)node.fileSystemRepresentation;
  args[n++] = "--disable-warning=ExperimentalWarning";
  args[n++] = (char *)script.fileSystemRepresentation;
  for (int i = 1; i < argc; i++) args[n++] = argv[i];
  execv(args[0], args);
  perror(args[0]);
  return 72;
}

@interface Loge : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property(strong) NSWindow *window;
@property(strong) WKWebView *web;
@property(strong) WKUserContentController *scripts;
@property(strong) NSButton *back;
@property(strong) NSEvent *down;
@property(copy) NSString *home, *watch, *player, *splash, *reopen, *version;
/** what the launcher said last while a new version proves itself (splash.html, "checking") */
@property(copy) NSDictionary *progress;
@property pid_t pid;
/** to the launcher while it starts Loge (callOff) */
@property(strong) NSFileHandle *launcher;
/**
 * hidden: closed while Loge started, to come back when it is opened again. again: opened while Loge ends, to start once more
 * afterwards. leaving: the session ends, nothing starts any more. answered: Loge has ended and macOS knows whether the app
 * goes, too
 */
@property BOOL starting, quitting, buttons, updating, misplaced, hidden, checking, again, leaving, answered;
/** when macOS said that the session ends, by the time since the computer started; 0: never */
@property NSTimeInterval powerOff;
@property(strong) dispatch_source_t ended;
- (void)finish;
- (void)over;
@end

/** The height of the title bar with the toolbar below, and of the pages' own bar (styles.css of the panel and the player). */
static const CGFloat BAR = 52;

@implementation Loge

/** A line {"progress": {…}} of the launcher, which comes before its answer; nil for any other. */
static NSDictionary *progressIn(NSData *line) {
  id v = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
  id p = [v isKindOfClass:NSDictionary.class] ? v[@"progress"] : nil;
  return [p isKindOfClass:NSDictionary.class] ? p : nil;
}

/** `Loge start --window …` with the arguments, the way the command line runs it; `progress` gets the lines before its answer. */
- (void)run:(NSArray<NSString *> *)args
        wait:(NSTimeInterval)seconds
    progress:(void (^)(NSDictionary *p))progress
        done:(void (^)(int code, NSString *out, NSString *err))done {
  NSTask *t = [NSTask new];
  t.executableURL = [NSURL fileURLWithPath:resource(@"runtime/node")];
  t.arguments = [@[ @"--disable-warning=ExperimentalWarning", resource(@"app/src/desktop/main.ts") ] arrayByAddingObjectsFromArray:args];
  NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
  [env removeObjectsForKeys:@[ @"NODE_OPTIONS", @"NODE_PATH" ]];
  env[@"NODE_ENV"] = @"production";
  t.environment = env;
  NSPipe *out = [NSPipe pipe], *err = [NSPipe pipe];
  t.standardOutput = out;
  t.standardError = err;
  t.standardInput = [NSFileHandle fileHandleWithNullDevice];
  if (progress) {
    // written to before the launcher is there, a line waits for it in the pipe
    NSPipe *in = [NSPipe pipe];
    t.standardInput = in;
    self.launcher = in.fileHandleForWriting;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    NSError *e;
    if (![t launchAndReturnError:&e]) {
      dispatch_async(dispatch_get_main_queue(), ^{ done(-1, @"", e.localizedDescription); });
      return;
    }
    // up to its answer only: what it starts in the background keeps the pipe open
    __block NSData *line = nil;
    dispatch_semaphore_t got = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      NSMutableData *buf = [NSMutableData data];
      for (NSData *d; !line && (d = [out.fileHandleForReading availableData]).length;) {
        [buf appendData:d];
        for (const char *nl; !line && (nl = memchr(buf.bytes, '\n', buf.length));) {
          NSUInteger n = (NSUInteger)(nl - (const char *)buf.bytes);
          NSData *one = [buf subdataWithRange:NSMakeRange(0, n)];
          [buf replaceBytesInRange:NSMakeRange(0, n + 1) withBytes:NULL length:0];
          NSDictionary *p = progress ? progressIn(one) : nil;
          if (p) dispatch_async(dispatch_get_main_queue(), ^{ progress(p); });
          else line = one;
        }
      }
      if (!line) line = buf;
      dispatch_semaphore_signal(got);
    });
    __block NSData *text;
    dispatch_semaphore_t read = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      text = [err.fileHandleForReading readDataToEndOfFileAndReturnError:nil];
      dispatch_semaphore_signal(read);
    });
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (t.running && end.timeIntervalSinceNow > 0) [NSThread sleepForTimeInterval:0.05];
    int code = -1;
    if (t.running) [t terminate];
    else code = t.terminationStatus;
    dispatch_semaphore_wait(got, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    dispatch_semaphore_wait(read, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    NSString *o = [[NSString alloc] initWithData:line encoding:NSUTF8StringEncoding] ?: @"";
    NSString *r = text ? [[NSString alloc] initWithData:text encoding:NSUTF8StringEncoding] : @"";
    if (code == -1 && !r.length) r = @"Loge did not answer in time.";
    dispatch_async(dispatch_get_main_queue(), ^{
      done(code, o, [r stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]);
    });
  });
}

- (void)applicationDidFinishLaunching:(NSNotification *)n {
  NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  [self menus];
  self.splash = [NSString stringWithContentsOfFile:resource(@"splash.html") encoding:NSUTF8StringEncoding error:nil] ?: @"";

  NSColor *bg = [NSColor colorWithSRGBRed:10 / 255.0 green:11 / 255.0 blue:15 / 255.0 alpha:1];
  NSRect area = NSScreen.mainScreen.visibleFrame;
  NSRect frame = NSMakeRect(0, 0, MIN(1280, area.size.width - 80), MIN(800, area.size.height - 80));
  self.window = [[NSWindow alloc] initWithContentRect:frame
                                            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                                                      NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
  self.window.title = @"Loge";
  self.window.titlebarAppearsTransparent = YES;
  self.window.titleVisibility = NSWindowTitleHidden;
  [self tall:YES];
  self.window.backgroundColor = bg;
  self.window.minSize = NSMakeSize(720, 480);
  self.window.delegate = self;
  self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
  self.window.releasedWhenClosed = NO;
  [self.window center];
  self.window.frameAutosaveName = @"Loge";

  WKWebViewConfiguration *c = [WKWebViewConfiguration new];
  c.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
  c.allowsAirPlayForMediaPlayback = YES;
  if (@available(macOS 12.3, *)) c.preferences.elementFullscreenEnabled = YES;
  // Jellyfin's web app tells Safari by this; the panel tells the window by the last word (web/src/lib/edition.ts)
  // read once: after a failed update the app at this path is the version before (finish)
  self.version = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"0";
  c.applicationNameForUserAgent = [NSString stringWithFormat:@"Version/18.0 Safari/605.1.15 LogeDesktop/%@", self.version];
  [c.userContentController addScriptMessageHandler:self name:@"loge"];
  self.scripts = c.userContentController;
  [self tell:YES];
  self.web = [[WKWebView alloc] initWithFrame:frame configuration:c];
  self.web.navigationDelegate = self;
  self.web.UIDelegate = self;
  self.web.allowsBackForwardNavigationGestures = YES;
  [self.web setValue:@NO forKey:@"drawsBackground"];
  if (@available(macOS 13.3, *)) self.web.inspectable = getenv("LOGE_DESKTOP_DEVTOOLS") && !strcmp(getenv("LOGE_DESKTOP_DEVTOOLS"), "1");
  self.web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  NSView *content = self.window.contentView;
  self.web.frame = content.bounds;
  [content addSubview:self.web];

  // over a page without Loge's bar (Jellyfin's own, from Settings): the way back
  self.back = [NSButton buttonWithTitle:@"‹ Loge" target:self action:@selector(settings:)];
  self.back.bordered = NO;
  self.back.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
  self.back.accessibilityLabel = @"Back to Loge";
  [self.back sizeToFit];
  self.back.frameOrigin = NSMakePoint(90, content.bounds.size.height - (BAR + self.back.frame.size.height) / 2);
  self.back.autoresizingMask = NSViewMinYMargin | NSViewMaxXMargin;
  self.back.hidden = YES;
  [content addSubview:self.back];
  // where the page asks to be moved, the button went down (didReceiveScriptMessage)
  [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown
                                        handler:^NSEvent *(NSEvent *e) {
                                          self.down = e;
                                          return e;
                                        }];

  // logging out, a restart, a shutdown: said before the apps are asked to quit
  [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self
                                                     selector:@selector(sessionEnds:)
                                                         name:NSWorkspaceWillPowerOffNotification
                                                       object:nil];

  [self.window makeKeyAndOrderFront:nil];
  [NSApp activateIgnoringOtherApps:YES];
  [self start];
}

- (void)sessionEnds:(NSNotification *)n {
  self.leaving = YES;
  self.powerOff = NSProcessInfo.processInfo.systemUptime;
  // it has quit and waits for the check of a new version: macOS does not ask again meanwhile (applicationShouldTerminate)
  if (self.quitting && self.progress && !self.answered) [self over];
}

/** Whether the quit that is being answered comes from the end of the session: only then its event has a reason. */
static BOOL sessionQuit(void) {
  const AEKeyword reason = 'why?'; // kAEQuitReason
  return [[NSAppleEventManager sharedAppleEventManager].currentAppleEvent attributeDescriptorForKeyword:reason] != nil;
}

/** With an empty toolbar the title bar is as high as the pages' bar, and macOS centres the buttons in it. */
- (void)tall:(BOOL)on {
  if (!on) {
    self.window.toolbar = nil;
    return;
  }
  NSToolbar *t = [[NSToolbar alloc] initWithIdentifier:@"Loge"];
  self.window.toolbar = t;
  if (@available(macOS 11.0, *)) {
    self.window.toolbarStyle = NSWindowToolbarStyleUnified;
    self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
  }
}

/** Tells the pages, this one and every later one, whether the three buttons are on their bar. */
- (void)tell:(BOOL)buttons {
  self.buttons = buttons;
  NSString *js = buttons ? @"document.documentElement.dataset.window = 'mac'" : @"delete document.documentElement.dataset.window";
  [self.scripts removeAllUserScripts];
  [self.scripts addUserScript:[[WKUserScript alloc] initWithSource:js injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  [self.web evaluateJavaScript:js completionHandler:nil];
}

/** "Back" may bring a page as it was left, without running its scripts again: before full screen, or in it. */
- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)n {
  [self tell:self.buttons];
  // a line that came while the start page loaded
  if (self.checking && self.progress)
    [self.web evaluateJavaScript:[NSString stringWithFormat:@"window.progress?.(%@)", scripted(self.progress)] completionHandler:nil];
}

/** In full screen the title bar only comes down over the page when the pointer is at the top. */
- (void)windowWillEnterFullScreen:(NSNotification *)n {
  [self tall:NO];
  [self tell:NO];
}
- (void)windowDidFailToEnterFullScreen:(NSWindow *)w {
  [self tall:YES];
  [self tell:YES];
}
- (void)windowDidExitFullScreen:(NSNotification *)n {
  [self tall:YES];
  [self tell:YES];
}

- (void)menus {
  NSMenu *bar = [NSMenu new];
  NSMenu *app = [self menu:@"Loge" in:bar];
  [app addItemWithTitle:@"About Loge" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
  [app addItem:NSMenuItem.separatorItem];
  [app addItemWithTitle:@"Settings…" action:@selector(settings:) keyEquivalent:@","].target = self;
  [app addItem:NSMenuItem.separatorItem];
  [app addItemWithTitle:@"Hide Loge" action:@selector(hide:) keyEquivalent:@"h"];
  [app addItemWithTitle:@"Quit Loge" action:@selector(terminate:) keyEquivalent:@"q"];
  // without these, ⌘C and ⌘V do nothing in a web page
  NSMenu *edit = [self menu:@"Edit" in:bar];
  [edit addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
  [edit addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"Z"];
  [edit addItem:NSMenuItem.separatorItem];
  [edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
  [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
  [edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
  [edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
  NSMenu *view = [self menu:@"View" in:bar];
  [view addItemWithTitle:@"Watch" action:@selector(watching:) keyEquivalent:@"1"].target = self;
  [view addItemWithTitle:@"Settings" action:@selector(settings:) keyEquivalent:@"2"].target = self;
  [view addItem:NSMenuItem.separatorItem];
  [view addItemWithTitle:@"Back" action:@selector(goBack:) keyEquivalent:@"["];
  [view addItemWithTitle:@"Reload" action:@selector(reload:) keyEquivalent:@"r"];
  [view addItem:NSMenuItem.separatorItem];
  NSMenuItem *fs = [view addItemWithTitle:@"Enter Full Screen" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
  fs.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
  NSMenu *win = [self menu:@"Window" in:bar];
  [win addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  [win addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
  NSApp.mainMenu = bar;
  NSApp.windowsMenu = win;
}

- (NSMenu *)menu:(NSString *)title in:(NSMenu *)bar {
  NSMenuItem *item = [bar addItemWithTitle:title action:nil keyEquivalent:@""];
  NSMenu *m = [[NSMenu alloc] initWithTitle:title];
  item.submenu = m;
  return m;
}

/** JSON that can stand in a script: nothing in it may end the script. */
static NSString *scripted(NSDictionary *d) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
  return [[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] stringByReplacingOccurrencesOfString:@"<" withString:@"\\u003c"];
}

- (void)show:(NSString *)state detail:(NSString *)detail {
  [self show:state detail:detail with:nil];
}

- (void)show:(NSString *)state detail:(NSString *)detail with:(NSDictionary *)more {
  NSMutableDictionary *d = [NSMutableDictionary dictionaryWithDictionary:more ?: @{}];
  d[@"state"] = state;
  d[@"detail"] = detail ?: @"";
  self.checking = [state isEqualToString:@"checking"];
  [self.web loadHTMLString:[self.splash stringByReplacingOccurrencesOfString:@"/*STATE*/ null" withString:scripted(d)] baseURL:nil];
}

/** A new version proves itself: what it waits for, on the page that is there, or on a new one. */
- (void)checking:(NSDictionary *)p {
  self.progress = p;
  // the session ended before the first of these lines: only now is it known that this start is a check (sessionEnds)
  if (self.quitting && self.leaving && !self.answered) return [self over];
  if (self.quitting || self.updating) return;
  if (!self.checking) return [self show:@"checking" detail:@"" with:p];
  [self.web evaluateJavaScript:[NSString stringWithFormat:@"window.progress?.(%@)", scripted(p)] completionHandler:nil];
}

- (void)start {
  if (self.starting || self.quitting) return;
  self.starting = YES;
  self.progress = nil;
  // of the Loge before this one: with it, "stop" would leave this one running (finish)
  self.pid = 0;
  [self show:@"starting" detail:@""];
  [self run:@[ @"start", @"--window" ]
       wait:900 // the first start after an update has to prove itself, or the version before it comes back
   progress:^(NSDictionary *p) { [self checking:p]; }
       done:^(int code, NSString *out, NSString *err) {
         self.starting = NO;
         self.launcher = nil;
         self.progress = nil;
         NSDictionary *w = code == 0 ? [NSJSONSerialization JSONObjectWithData:[out dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil] : nil;
         NSDictionary *u = [w isKindOfClass:NSDictionary.class] ? w[@"update"] : nil;
         if ([u isKindOfClass:NSDictionary.class]) return [self update:u];
         if ([w isKindOfClass:NSDictionary.class] && w[@"misplaced"]) return [self misplace];
         BOOL up = [w isKindOfClass:NSDictionary.class] && [w[@"open"] isKindOfClass:NSString.class];
         if (up) self.pid = [w[@"pid"] intValue];
         // closed while it started: only now is there a Loge to stop
         if (self.quitting) return [self finish];
         // not from here: this block is in the main queue, and so would the answer be that terminate: waits for (over)
         if (self.hidden) return [self performSelector:@selector(quitHidden) withObject:nil afterDelay:0];
         if (!up) {
           [self show:@"failed" detail:err.length ? err : [NSString stringWithFormat:@"exit code %d", code]];
           return;
         }
         self.home = w[@"home"];
         self.watch = w[@"watch"];
         self.player = w[@"player"];
         self.reopen = w[@"reopen"];
         [self follow:self.pid];
         [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:w[@"open"]]]];
       }];
}

/** The start is over and its window was closed meanwhile. */
- (void)quitHidden {
  // opened again in this very moment: it quits and comes back, as at any other time
  if (!self.hidden) self.again = YES;
  self.hidden = NO;
  [NSApp terminate:nil];
}

/** An update takes over and opens the new app when it is done; this one must be gone first, and has nothing to stop. */
- (void)update:(NSDictionary *)u {
  self.updating = YES;
  if (self.quitting) return [NSApp replyToApplicationShouldTerminate:YES];
  [self show:@"updating"
      detail:[u[@"version"] isKindOfClass:NSString.class] ? u[@"version"] : @""
        with:[u[@"back"] isEqual:@YES] ? @{@"back" : @YES} : nil];
  // long enough to read why the window goes
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
}

/**
 * Opened on the disk image, or where macOS put a copy of it (src/desktop/system.ts): the page says where Loge belongs. It has
 * started nothing, so it stops nothing either: an installed Loge that runs meanwhile goes on.
 */
- (void)misplace {
  self.misplaced = YES;
  if (self.quitting) return [NSApp replyToApplicationShouldTerminate:YES];
  if (self.hidden) return [NSApp terminate:nil];
  [self show:@"misplaced" detail:@""];
}

/** Loge itself ended: "stop" in a terminal, a crash, the end of the session. */
- (void)follow:(pid_t)pid {
  if (self.ended) dispatch_source_cancel(self.ended);
  self.ended = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, pid, DISPATCH_PROC_EXIT, dispatch_get_main_queue());
  dispatch_source_set_event_handler(self.ended, ^{
    if (self.pid != pid || self.quitting) return;
    self.home = self.watch = nil;
    // "Restart and install": it ended to be started again
    if (self.reopen && [NSFileManager.defaultManager removeItemAtPath:self.reopen error:nil]) [self start];
    else [self show:@"stopped" detail:@""];
  });
  dispatch_resume(self.ended);
  // gone already, before the source was there
  if (kill(pid, 0) && errno == ESRCH) [self show:@"stopped" detail:@""];
}

- (void)watching:(id)sender {
  if (self.watch) [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:self.watch]]];
}
- (void)settings:(id)sender {
  if (self.home) [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:self.home]]];
}

/** A page of the panel or the player has Loge's bar, up to the window's top edge; Jellyfin's own pages start below one. */
- (void)fit {
  NSURL *u = self.web.URL;
  NSString *at = u.absoluteString ?: @"";
  BOOL plain = [u.scheme isEqualToString:@"http"] && self.home && ![at hasPrefix:self.home] && ![at hasPrefix:self.player];
  NSRect r = self.window.contentView.bounds;
  if (plain) r.size.height -= BAR;
  self.web.frame = r;
  self.back.hidden = !plain;
}

static BOOL ours(NSURL *u) {
  if ([u.scheme isEqualToString:@"about"] || [u.scheme isEqualToString:@"data"]) return YES;
  return [u.scheme isEqualToString:@"http"] && [u.host isEqualToString:@"127.0.0.1"];
}

/** Only web pages leave the window, in the browser: a link must not start programs on this computer. */
static void outside(NSURL *u) {
  if ([u.scheme isEqualToString:@"https"] || [u.scheme isEqualToString:@"http"]) [NSWorkspace.sharedWorkspace openURL:u];
}

- (void)webView:(WKWebView *)w
    decidePolicyForNavigationAction:(WKNavigationAction *)a
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  NSURL *u = a.request.URL;
  // frames in a page (a trailer from a video site in Jellyfin) stay web pages, never another kind of link
  if (!a.targetFrame.isMainFrame && a.targetFrame)
    return decide([@[ @"https", @"http", @"about", @"data", @"blob" ] containsObject:u.scheme.lowercaseString] ? WKNavigationActionPolicyAllow
                                                                                                        : WKNavigationActionPolicyCancel);
  if (ours(u)) return decide(WKNavigationActionPolicyAllow);
  decide(WKNavigationActionPolicyCancel);
  outside(u);
}

- (void)webView:(WKWebView *)w didCommitNavigation:(WKNavigation *)n {
  [self fit];
}

/** target=_blank and window.open: here when it is Loge's, in the browser otherwise. */
- (WKWebView *)webView:(WKWebView *)w
    createWebViewWithConfiguration:(WKWebViewConfiguration *)c
               forNavigationAction:(WKNavigationAction *)a
                    windowFeatures:(WKWindowFeatures *)f {
  if (ours(a.request.URL)) [w loadRequest:a.request];
  else outside(a.request.URL);
  return nil;
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)w {
  [w reload];
}

- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)n withError:(NSError *)e {
  if (e.code == NSURLErrorCancelled) return;
  [self show:@"failed" detail:e.localizedDescription];
}

- (void)webView:(WKWebView *)w runJavaScriptAlertPanelWithMessage:(NSString *)m initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(void))done {
  NSAlert *a = [NSAlert new];
  a.messageText = m;
  [a beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { done(); }];
}

- (void)webView:(WKWebView *)w runJavaScriptConfirmPanelWithMessage:(NSString *)m initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(BOOL))done {
  NSAlert *a = [NSAlert new];
  a.messageText = m;
  [a addButtonWithTitle:@"OK"];
  [a addButtonWithTitle:@"Cancel"];
  [a beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { done(r == NSAlertFirstButtonReturn); }];
}

/** The preset import takes a file. */
- (void)webView:(WKWebView *)w runOpenPanelWithParameters:(WKOpenPanelParameters *)p initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSArray<NSURL *> *))done {
  NSOpenPanel *o = [NSOpenPanel openPanel];
  o.allowsMultipleSelection = p.allowsMultipleSelection;
  [o beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { done(r == NSModalResponseOK ? o.URLs : nil); }];
}

- (void)userContentController:(WKUserContentController *)u didReceiveScriptMessage:(WKScriptMessage *)m {
  // the start page only, which has no address
  NSString *from = m.frameInfo.request.URL.absoluteString ?: @"";
  if ([m.body isEqual:@"start"] && ([from isEqualToString:@""] || [from hasPrefix:@"about:"])) [self start];
  if (self.window.styleMask & NSWindowStyleMaskFullScreen) return;
  // the bar of the page moves the window like a title bar, while the button is still down
  if ([m.body isEqual:@"drag"] && self.down.window == self.window && (NSEvent.pressedMouseButtons & 1)) [self.window performWindowDragWithEvent:self.down];
  if ([m.body isEqual:@"zoom"]) {
    // what the person chose for a double click on a title bar
    NSString *act = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
    if ([act isEqualToString:@"Minimize"]) [self.window performMiniaturize:nil];
    else if (![act isEqualToString:@"None"]) [self.window performZoom:nil];
  }
}

/**
 * While Loge starts, the first start after an update included, closing the window only hides it: opening Loge brings it back
 * with what it waits for. When the start is over, Loge quits.
 */
- (BOOL)windowShouldClose:(NSWindow *)w {
  if (!self.starting || self.quitting) return YES;
  self.hidden = YES;
  [w orderOut:nil];
  return NO;
}

/** The icon in the Dock, or the app opened once more. */
- (BOOL)applicationShouldHandleReopen:(NSApplication *)a hasVisibleWindows:(BOOL)visible {
  // Loge ends undisturbed first (finish); after the answer nothing can change it any more
  if (!self.quitting) [self showAgain];
  else if (!self.answered) self.again = YES;
  return NO;
}

/** ⌘-Tab, too, finds the window that was closed while Loge started. */
- (void)applicationDidBecomeActive:(NSNotification *)n {
  if (self.hidden) [self showAgain];
}

- (void)showAgain {
  if (self.quitting) return;
  self.hidden = NO;
  if (self.window.isMiniaturized) [self.window deminiaturize:nil];
  [self.window makeKeyAndOrderFront:nil];
}

/** One window: closing it quits, as in System Settings. Loge runs as long as its window. macOS asks when it is hidden, too. */
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)a {
  return !self.hidden;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)a {
  if (self.updating || self.misplaced) return NSTerminateNow;
  BOOL session = sessionQuit();
  // now and then macOS asks once more right after the answer: "later" would leave the app behind for good, without a window
  if (self.answered) return self.again && !self.leaving && !session ? NSTerminateCancel : NSTerminateNow;
  // the check of a new version takes minutes when it does not work; it goes on, or starts again next time, without this app
  if (session && self.progress) return NSTerminateNow;
  if (self.quitting) {
    if (session) self.leaving = YES;
    return NSTerminateLater;
  }
  // the window closed just after macOS said that the session ends; a logout that was called off counts no longer than this
  self.leaving = session || (self.powerOff > 0 && NSProcessInfo.processInfo.systemUptime - self.powerOff < 30);
  self.quitting = YES;
  [self.window orderOut:nil];
  // what plays stops now, not when Loge has ended
  [self.web loadHTMLString:@"" baseURL:nil];
  if (self.starting) [self callOff];
  else [self finish];
  return NSTerminateLater;
}

/**
 * Quit while Loge starts: the launcher ends what it has started (src/desktop/calloff.ts), and then answers as usual. The
 * first start after an update goes on to its end, for the version that is checked must not be taken back for this.
 */
- (void)callOff {
  int fd = self.launcher ? self.launcher.fileDescriptor : -1;
  if (fd < 0) return;
  fcntl(fd, F_SETNOSIGPIPE, 1); // the launcher may end this very moment
  if (write(fd, "quit\n", 5) < 0) perror("quit");
}

/** Ends this window's Loge only: after a failed update the version before runs from this very path, and must go on (#86). */
- (void)finish {
  NSMutableArray *args = [NSMutableArray arrayWithObjects:@"stop", @"--version", self.version, nil];
  if (self.pid > 0) [args addObjectsFromArray:@[ @"--pid", [NSString stringWithFormat:@"%d", self.pid] ]];
  [self run:args wait:60 progress:nil done:^(int code, NSString *out, NSString *err) { [self over]; }];
}

/** Loge has ended: this app goes, too, or calls that off and starts Loge anew when it was opened meanwhile. Still one app. */
- (void)over {
  BOOL stays = self.again && !self.leaving;
  self.answered = YES;
  [NSApp replyToApplicationShouldTerminate:!stays];
  if (!stays) return;
  // a second question about the same quit comes within milliseconds, and must not end the Loge that starts here
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    if (self.leaving) return [NSApp terminate:nil];
    self.again = self.quitting = self.answered = NO;
    self.home = self.watch = self.player = self.reopen = nil;
    [self showAgain];
    [NSApp activateIgnoringOtherApps:YES];
    [self start];
  });
}

- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)a {
  return YES;
}
@end

/** Two apps change places in one step: at no moment is there none. Node has only the rename that needs two. */
static int exchange(const char *a, const char *b) {
  if (!renamex_np(a, b, RENAME_SWAP)) return 0;
  int why = errno;
  perror("exchange");
  return why == EPERM ? 77 : 75;
}

int main(int argc, char **argv) {
  if (argc == 4 && !strcmp(argv[1], "exchange")) return exchange(argv[2], argv[3]);
  char raw[PATH_MAX], self[PATH_MAX];
  uint32_t size = sizeof raw;
  if (_NSGetExecutablePath(raw, &size) || !realpath(raw, self)) return 70;
  strlcpy(contents, dirname(dirname(self)), sizeof contents);
  // macOS adds -psn_… and -NS… settings; a word is a command
  if (argc > 1 && argv[1][0] != '-') return cli(argc, argv);
  @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    Loge *loge = [Loge new];
    app.delegate = loge;
    app.activationPolicy = NSApplicationActivationPolicyRegular;
    [app run];
  }
  return 0;
}
