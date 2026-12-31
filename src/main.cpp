/***************************************************
  Main of FingerprintDoorbell 
 ****************************************************/

#include <WiFi.h>
#include <DNSServer.h>
#include <time.h>
#include <ESPAsyncWebServer.h>
#include <SPIFFS.h>
#include <PubSubClient.h>
#include "FingerprintManager.h"
#include "SettingsManager.h"
#include "HomeAssistantDiscovery.h"
#include "SelfUpdate.h"
#include <esp_timer.h>
#include <esp_system.h>
#include "global.h"

enum class Mode { scan, enroll, wificonfig, maintenance };

const char* VersionInfo = "2.2.3 Grrzzz";

// ===================================================================================================================
// Caution: below are not the credentials for connecting to your home network, they are for the Access Point mode!!!
// ===================================================================================================================
const char* WifiConfigSsid = "FingerprintDoorbell-Config"; // SSID used for WiFi when in Access Point mode for configuration
const char* WifiConfigPassword = "12345678"; // password used for WiFi when in Access Point mode for configuration. Min. 8 chars needed!
IPAddress   WifiConfigIp(192, 168, 4, 1); // IP of access point in wifi config mode

const int   doorbellOutputPin = 19; // pin connected to the doorbell (when using hardware connection instead of mqtt to ring the bell)

#ifdef CUSTOM_GPIOS
  const int   customOutput1 = 18; // not used internally, but can be set over MQTT
  const int   customOutput2 = 26; // not used internally, but can be set over MQTT
  const int   customInput1 = 21; // not used internally, but changes are published over MQTT
  const int   customInput2 = 22; // not used internally, but changes are published over MQTT
  bool customInput1Value = false;
  bool customInput2Value = false;
#endif

const int logMessagesCount = 20;
String logMessages[logMessagesCount]; // log messages, 0=most recent log message
bool shouldReboot = false;
bool gongRequested = false; // set by MQTT button, handled in loop()
unsigned long wifiReconnectPreviousMillis = 0;
unsigned long wifiWeakSince = 0;        // since when the signal is weaker than wifiWeakRssi (0 = not weak)
unsigned long wifiRoamPreviousMillis = 0; // last time the device reconnected because of a weak signal
const int wifiWeakRssi = -80;           // dBm
const unsigned long wifiWeakMillis = 5ul * 60 * 1000;      // weak for this long before reconnecting
const unsigned long wifiRoamPauseMillis = 30ul * 60 * 1000; // and at most once in this time
unsigned long mqttReconnectPreviousMillis = 0;
unsigned long mqttStatusPreviousMillis = 0;
const unsigned long mqttStatusIntervalMillis = 60000ul; // interval for publishing uptime, rssi, ...

String enrollId;
String enrollName;
String numIterations;
Mode currentMode = Mode::scan;

FingerprintManager fingerManager;
SettingsManager settingsManager;
bool needMaintenanceMode = false;

const byte DNS_PORT = 53;
DNSServer dnsServer;
AsyncWebServer webServer(80); // AsyncWebServer  on port 80
AsyncEventSource events("/events"); // event source (Server-Sent events)

WiFiClient espClient;
PubSubClient mqttClient(espClient);
long lastMsg = 0;
char msg[50];
int value = 0;
bool mqttConfigValid = true;


Match lastMatch;

// last doorbell event (shown on the web dashboard)
String lastEventType = ""; // "match", "ring" or "disabled"
String lastEventName = "";
int lastEventId = 0;
int lastEventConfidence = 0;
String lastEventTime = "";

String jsonEscape(const String& in) {
  String out;
  for (unsigned int i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '"' || c == '\\')
      out += '\\';
    if (c >= 32)
      out += c;
  }
  return out;
}

// Optional password protection for the web interface and HTTP API (session cookie in RAM, disabled when webPassword is empty).
static const int MAX_AUTH_SESSIONS = 4;
static String authSessions[MAX_AUTH_SESSIONS];
static int authSessionNext = 0;
static int authFailedAttempts = 0;
static unsigned long authLockUntilMs = 0;

static bool constTimeEq(const String& a, const String& b) {
  size_t la = a.length(), lb = b.length();
  unsigned char diff = (unsigned char)(la != lb);
  size_t n = la < lb ? la : lb;
  for (size_t i = 0; i < n; i++)
    diff |= (unsigned char)(a[i] ^ b[i]);
  return diff == 0;
}

static bool authEnabled() {
  return !settingsManager.getAppSettings().webPassword.isEmpty();
}

static String extractSessionCookie(AsyncWebServerRequest *request) {
  if (!request->hasHeader("Cookie"))
    return String();
  String cookie = request->header("Cookie");
  int pos = 0;
  while (pos < (int)cookie.length()) {
    while (pos < (int)cookie.length() && (cookie[pos] == ' ' || cookie[pos] == ';')) pos++;
    int end = cookie.indexOf(';', pos);
    if (end < 0) end = cookie.length();
    String part = cookie.substring(pos, end);
    if (part.startsWith("fd_session="))
      return part.substring(11);
    pos = end + 1;
  }
  return String();
}

static bool isAuthenticated(AsyncWebServerRequest *request) {
  if (!authEnabled())
    return true;
  String sid = extractSessionCookie(request);
  if (sid.isEmpty())
    return false;
  for (int i = 0; i < MAX_AUTH_SESSIONS; i++) {
    if (!authSessions[i].isEmpty() && constTimeEq(sid, authSessions[i]))
      return true;
  }
  return false;
}

static bool authorized(AsyncWebServerRequest *request) {
  if (isAuthenticated(request))
    return true;
  AsyncWebServerResponse *response = request->beginResponse(401, "application/json", "{\"authRequired\":true}");
  response->addHeader("Cache-Control", "no-store");
  request->send(response);
  return false;
}

static String createAuthSession() {
  char buf[33];
  snprintf(buf, sizeof(buf), "%08lx%08lx%08lx%08lx",
           (unsigned long)esp_random(), (unsigned long)esp_random(),
           (unsigned long)esp_random(), (unsigned long)esp_random());
  String sid(buf);
  authSessions[authSessionNext] = sid;
  authSessionNext = (authSessionNext + 1) % MAX_AUTH_SESSIONS;
  return sid;
}

static void clearAuthSession(const String& sid) {
  if (sid.isEmpty()) return;
  for (int i = 0; i < MAX_AUTH_SESSIONS; i++) {
    if (!authSessions[i].isEmpty() && constTimeEq(sid, authSessions[i]))
      authSessions[i] = "";
  }
}

static void clearAllAuthSessions() {
  for (int i = 0; i < MAX_AUTH_SESSIONS; i++)
    authSessions[i] = "";
  authSessionNext = 0;
}

static void setSessionCookie(AsyncWebServerResponse *response, const String& sid, bool clear = false) {
  if (clear)
    response->addHeader("Set-Cookie", "fd_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
  else
    response->addHeader("Set-Cookie", "fd_session=" + sid + "; Path=/; HttpOnly; SameSite=Lax");
}

// Everything that changes something needs the token that /api/status hands out. A web page on another site
// (form, image, link) can send requests to the device but cannot read the token, so it cannot forge them.
static String csrfToken;
static bool trusted(AsyncWebServerRequest *request) {
  if (!authorized(request))
    return false;
  if (csrfToken.length() && request->arg("token") == csrfToken)
    return true;
  request->send(403, "text/plain", "missing or wrong token (read it from /api/status)");
  return false;
}

// Recovery page: shown when a file of the web interface is missing (damaged filesystem, interrupted update).
// It only needs the update upload, which does not depend on the filesystem.
static const char RECOVERY_HTML[] PROGMEM = R"HTML(<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FingerprintDoorbell recovery</title>
<style>body{font:16px system-ui,sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem}button{padding:.5rem 1rem}</style></head><body>
<h2>Web interface missing</h2>
<p>The files of the web interface are missing or damaged, for example after an interrupted update. The device itself keeps running. Choose <b>update.zip</b> of the latest release to repair it.</p>
<input type="file" id="f" accept=".zip,.bin"> <button id="b">Install</button><p id="m"></p>
<script>
document.getElementById('b').onclick=async function(){
var f=document.getElementById('f').files[0],m=document.getElementById('m');
if(!f){m.textContent='Choose a file first';return;}
try{
var t=(await (await fetch('/api/status')).json()).token;
var d=new FormData();d.append('file',f,f.name);
m.textContent='Uploading, do not unplug the device...';
var r=await fetch('/api/update/upload?token='+encodeURIComponent(t),{method:'POST',body:d});
m.textContent=r.ok?'Installed. The device restarts, reload this page in about a minute.':'Failed: '+await r.text();
}catch(e){m.textContent='Failed: '+e.message;}
};
</script></body></html>)HTML";

// serves a file of the web interface, or the recovery page if it is not there (a missing file must not crash the device)
static void serveFile(AsyncWebServerRequest *request, const char* path, const char* type) {
  if (!SPIFFS.exists(path)) {
    request->send(503, "text/html", RECOVERY_HTML);
    return;
  }
  AsyncWebServerResponse *response = request->beginResponse(SPIFFS, path, type);
  response->addHeader("Cache-Control", "no-cache");
  request->send(response);
}

void sendJson(AsyncWebServerRequest *request, const String& json) {
  AsyncWebServerResponse *response = request->beginResponse(200, "application/json", json);
  response->addHeader("Cache-Control", "no-store");
  request->send(response);
}

// publishes the state of the switches (shared topic for state and command) retained
void publishControlState() {
  if (!mqttClient.connected())
    return;
  String rootTopic = settingsManager.getAppSettings().mqttRootTopic;
  mqttClient.publish((rootTopic + "/ignoreTouchRing").c_str(), fingerManager.getIgnoreTouchRing() ? "on" : "off", true);
  mqttClient.publish((rootTopic + "/ringEnabled").c_str(), settingsManager.getRingSettings().ringEnabled ? "on" : "off", true);
}

// stored values from older versions or other sources must never hang the loop
static uint32_t ringDelayMs() {
  return constrain(settingsManager.getRingSettings().ringDuration, 50, 5000);
}

void setRingEnabled(bool enabled) {
  RingSettings settings = settingsManager.getRingSettings();
  settings.ringEnabled = enabled;
  settingsManager.saveRingSettings(settings);
  if (mqttClient.connected())
    publishControlState(); // the log message is written when the retained message arrives
  else
    notifyClients(String("ringEnabled is now '") + (enabled ? "on" : "off") + "'");
}

// one entry per LED state: setting names are "<key>Color" and "<key>Sequence" (also the MQTT topic names)
struct LedSlot {
  const char* key;
  int8_t AppSettings::*color;
  int8_t AppSettings::*sequence;
};
const LedSlot ledSlots[] = {
  {"touchRing", &AppSettings::touchRingActiveColor, &AppSettings::touchRingActiveSequence},
  {"scan",      &AppSettings::scanColor,            &AppSettings::scanSequence},
  {"match",     &AppSettings::matchColor,           &AppSettings::matchSequence},
  {"ignore",    &AppSettings::ignoreColor,          &AppSettings::ignoreSequence},
  {"gongOff",   &AppSettings::gongOffColor,         &AppSettings::gongOffSequence},
};

void configLedRingFromSettings(const AppSettings& s) {
  auto style = [&](const LedSlot& slot, uint8_t speed) { return LedStyle{(uint8_t)(s.*slot.color), (uint8_t)(s.*slot.sequence), speed}; };
  fingerManager.configLedRing(style(ledSlots[0], 250), style(ledSlots[1], 25), style(ledSlots[2], 25), style(ledSlots[3], 250), style(ledSlots[4], 250));
}

void publishAllLedSettings(const AppSettings& s) {
  for (const LedSlot& slot : ledSlots) {
    publishLedSetting(mqttClient, s.mqttRootTopic, String(slot.key) + "Color", s.*slot.color, true);
    publishLedSetting(mqttClient, s.mqttRootTopic, String(slot.key) + "Sequence", s.*slot.sequence, false);
  }
}

// changes an LED setting by its R503 value (1-7 colors, 1-4 sequence), persists and applies it immediately
void applyLedSettingValue(const String& setting, int value) {
  AppSettings settings = settingsManager.getAppSettings();
  bool found = false;
  for (const LedSlot& slot : ledSlots) {
    if (setting == String(slot.key) + "Color" && value >= 1 && value <= 7) { settings.*slot.color = value; found = true; }
    else if (setting == String(slot.key) + "Sequence" && value >= 1 && value <= 4) { settings.*slot.sequence = value; found = true; }
  }
  if (!found)
    return;

  settingsManager.saveAppSettings(settings);
  configLedRingFromSettings(settings);
  if (currentMode == Mode::scan && fingerManager.connected)
    fingerManager.setLedRingReady();
  if (mqttClient.connected())
    publishAllLedSettings(settings);
}

String getStatusJson() {
  const AppSettings s = settingsManager.getAppSettings();
  const char* modeName = "scan";
  if (currentMode == Mode::enroll) modeName = "enroll";
  else if (currentMode == Mode::maintenance) modeName = "maintenance";
  else if (currentMode == Mode::wificonfig) modeName = "wificonfig";
  const char* mqttState = !s.mqttEnabled ? "disabled" : s.mqttServer.isEmpty() ? "unconfigured" : (mqttClient.connected() ? "connected" : "disconnected");

  String json = "{";
  json += "\"hostname\":\"" + jsonEscape(settingsManager.getWifiSettings().hostname) + "\"";
  json += ",\"version\":\"" + jsonEscape(VersionInfo) + "\"";
  json += ",\"uptime\":" + String((uint32_t)(esp_timer_get_time() / 1000000ULL));
  json += ",\"rssi\":" + String(WiFi.RSSI());
  json += ",\"ssid\":\"" + jsonEscape(WiFi.SSID()) + "\"";
  json += ",\"ip\":\"" + WiFi.localIP().toString() + "\"";
  json += ",\"heap\":" + String(ESP.getFreeHeap());
  json += String(",\"mode\":\"") + modeName + "\"";
  json += String(",\"sensorConnected\":") + (fingerManager.connected ? "true" : "false");
  json += String(",\"pairingValid\":") + (s.sensorPairingValid ? "true" : "false");
  json += String(",\"mqtt\":\"") + mqttState + "\"";
  json += ",\"mqttServer\":\"" + jsonEscape(s.mqttServer) + "\"";
  json += String(",\"haDiscovery\":") + (s.haDiscovery ? "true" : "false");
  json += String(",\"ignoreTouch\":") + (fingerManager.getIgnoreTouchRing() ? "true" : "false");
  json += String(",\"ringEnabled\":") + (settingsManager.getRingSettings().ringEnabled ? "true" : "false");
  json += ",\"fingerCount\":" + String(fingerManager.getFingerCount());
  json += String(",\"authEnabled\":") + (authEnabled() ? "true" : "false");
  json += ",\"token\":\"" + csrfToken + "\"";
  json += ",\"update\":" + selfUpdateStatusJson();
  {
    // why the device (re)started last time: useful when an update or a crash interrupted it
    static const char* const reasons[] = {"unknown", "power on", "external", "software", "panic", "interrupt watchdog", "task watchdog", "other watchdog", "deep sleep", "brownout", "sdio"};
    int reason = (int)esp_reset_reason();
    json += String(",\"resetReason\":\"") + (reason >= 0 && reason < 11 ? reasons[reason] : "unknown") + "\"";
  }
    uint32_t storageUsed, storageTotal;
  FingerprintManager::storageStats(storageUsed, storageTotal);
  json += ",\"storage\":{\"used\":" + String(storageUsed) + ",\"total\":" + String(storageTotal) + "}";
  json += ",\"sensor\":" + fingerManager.sensorInfoJson();
  {
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    json += String(",\"sys\":{\"chip\":\"ESP32\",\"rev\":") + chip.revision + ",\"cores\":" + chip.cores + ",\"mhz\":" + ESP.getCpuFreqMHz()
            + ",\"flash\":" + ESP.getFlashChipSize() + ",\"heapMin\":" + ESP.getMinFreeHeap() + ",\"heapBlock\":" + ESP.getMaxAllocHeap()
            + ",\"temp\":" + String(temperatureRead(), 1) + ",\"heapTotal\":" + ESP.getHeapSize() + ",\"sdk\":\"" + ESP.getSdkVersion() + "\",\"build\":\"" + __DATE__ + " " + __TIME__ + "\""
            + ",\"mac\":\"" + WiFi.macAddress() + "\",\"channel\":" + WiFi.channel() + ",\"gateway\":\"" + WiFi.gatewayIP().toString()
            + "\",\"netmask\":\"" + WiFi.subnetMask().toString() + "\",\"dns\":\"" + WiFi.dnsIP().toString() + "\",\"bssid\":\"" + WiFi.BSSIDstr() + "\"}";
  }
  // device clock (time zone applied), used by the web interface to mark "now" in the schedule views
  struct tm clockInfo;
  if (getLocalTime(&clockInfo, 0)) {
    char isoBuf[32];
    strftime(isoBuf, sizeof(isoBuf), "%Y-%m-%dT%H:%M:%S%z", &clockInfo);
    json += ",\"clock\":{\"day\":" + String((clockInfo.tm_wday + 6) % 7) + ",\"min\":" + String(clockInfo.tm_hour * 60 + clockInfo.tm_min) + ",\"iso\":\"" + isoBuf + "\"}";
  }
  json += ",\"lastEvent\":{\"type\":\"" + lastEventType + "\",\"name\":\"" + jsonEscape(lastEventName) + "\",\"id\":" + String(lastEventId)
          + ",\"confidence\":" + String(lastEventConfidence) + ",\"time\":\"" + jsonEscape(lastEventTime) + "\"}";
  // log messages, oldest first
  json += ",\"log\":[";
  bool firstLog = true;
  for (int i = logMessagesCount - 1; i >= 0; i--) {
    if (logMessages[i] != "") {
      if (!firstLog)
        json += ",";
      json += "\"" + jsonEscape(logMessages[i]) + "\"";
      firstLog = false;
    }
  }
  json += "]";
  return json + "}";
}

String getSettingsJson() {
  const AppSettings s = settingsManager.getAppSettings();
  const RingSettings r = settingsManager.getRingSettings();
  const WifiSettings w = settingsManager.getWifiSettings();
  String json = "{";
  json += String("\"mqttEnabled\":") + (s.mqttEnabled ? "true" : "false");
  json += ",\"mqttServer\":\"" + jsonEscape(s.mqttServer) + "\"";
  json += ",\"mqttUsername\":\"" + jsonEscape(s.mqttUsername) + "\"";
  json += ",\"mqttPassword\":\"" + jsonEscape(s.mqttPassword) + "\"";
  json += ",\"mqttRootTopic\":\"" + jsonEscape(s.mqttRootTopic) + "\"";
  json += ",\"ntpServer\":\"" + jsonEscape(s.ntpServer) + "\"";
  json += ",\"timezone\":\"" + jsonEscape(s.timezone) + "\"";
  json += String(",\"haDiscovery\":") + (s.haDiscovery ? "true" : "false");
  json += ",\"haDiscoveryPrefix\":\"" + jsonEscape(s.haDiscoveryPrefix) + "\"";
  json += ",\"touchRingActiveColor\":" + String(s.touchRingActiveColor);
  json += ",\"touchRingActiveSequence\":" + String(s.touchRingActiveSequence);
  json += ",\"scanColor\":" + String(s.scanColor);
  json += ",\"matchColor\":" + String(s.matchColor);
  json += ",\"scanSequence\":" + String(s.scanSequence);
  json += ",\"matchSequence\":" + String(s.matchSequence);
  json += ",\"ignoreColor\":" + String(s.ignoreColor);
  json += ",\"ignoreSequence\":" + String(s.ignoreSequence);
  json += ",\"gongOffColor\":" + String(s.gongOffColor);
  json += ",\"gongOffSequence\":" + String(s.gongOffSequence);
  json += String(",\"ringEnabled\":") + (r.ringEnabled ? "true" : "false");
  json += ",\"ringDuration\":" + String(r.ringDuration);
  // network: the Wi-Fi password never leaves the device, "********" stands for "keep the stored one"
  json += ",\"hostname\":\"" + jsonEscape(w.hostname) + "\"";
  json += ",\"ssid\":\"" + jsonEscape(w.ssid) + "\"";
  json += String(",\"wifiPassword\":\"") + (w.password.isEmpty() ? "" : "********") + "\"";
  json += String(",\"staticIp\":") + (w.staticIp ? "true" : "false");
  json += ",\"ip\":\"" + jsonEscape(w.ip) + "\"";
  json += ",\"subnet\":\"" + jsonEscape(w.subnet) + "\"";
  json += ",\"gateway\":\"" + jsonEscape(w.gateway) + "\"";
  json += ",\"dns\":\"" + jsonEscape(w.dns) + "\"";
  json += ",\"txPower\":" + String(w.txPower);
  json += String(",\"modemSleep\":") + (w.modemSleep ? "true" : "false");
  json += String(",\"webAuthEnabled\":") + (!s.webPassword.isEmpty() ? "true" : "false");
  json += String(",\"webPassword\":\"") + (s.webPassword.isEmpty() ? "" : "********") + "\"";
  return json + "}";
}

void addLogMessage(const String& message) {
  // shift all messages in array by 1, oldest message will die
  for (int i=logMessagesCount-1; i>0; i--)
    logMessages[i]=logMessages[i-1];
  logMessages[0]=message;
}

String getLogMessagesAsHtml() {
  String html = "";
  for (int i=logMessagesCount-1; i>=0; i--) {
    if (logMessages[i]!="")
      html = html + logMessages[i] + "<br>";
  }
  return html;
}

String getTimestampString(){
  struct tm timeinfo;
  if(!getLocalTime(&timeinfo, 0)){
    Serial.println("Failed to obtain time");
    return "no time";
  }
  
  char buffer[25];
  strftime(buffer,sizeof(buffer),"%Y-%m-%d %H:%M:%S %Z", &timeinfo);
  String datetime = String(buffer);
  return datetime;
}

/* wait for maintenance mode or timeout 5s */
bool waitForMaintenanceMode() {
  needMaintenanceMode = true;
  unsigned long startMillis = millis();
  while (currentMode != Mode::maintenance) {
    if ((millis() - startMillis) >= 5000ul) {
      needMaintenanceMode = false;
      return false;
    }
    delay(50);
  }
  needMaintenanceMode = false;
  return true;
}

// Replaces placeholder in HTML pages
// returns attribute ("selected"/"checked") if the numeric suffix of the template variable equals the current value
String selectedIf(int currentValue, const String& var, const char* prefix, const char* attribute) {
  return (var.substring(strlen(prefix)).toInt() == currentValue) ? attribute : "";
}

String processor(const String& var){
  if(var == "LOGMESSAGES"){
    return getLogMessagesAsHtml();
  } else if (var == "FINGERLIST") {
    return fingerManager.getFingerListAsHtmlOptionList();
  } else if (var == "HOSTNAME") {
    return settingsManager.getWifiSettings().hostname;
  } else if (var == "VERSIONINFO") {
    return VersionInfo;
  } else if (var == "WIFI_SSID") {
    return settingsManager.getWifiSettings().ssid;
  } else if (var == "WIFI_PASSWORD") {
    if (settingsManager.getWifiSettings().password.isEmpty())
      return "";
    else
      return "********"; // for security reasons the wifi password will not left the device once configured
  } else if (var == "MQTT_SERVER") {
    return settingsManager.getAppSettings().mqttServer;
  } else if (var == "MQTT_USERNAME") {
    return settingsManager.getAppSettings().mqttUsername;
  } else if (var == "MQTT_PASSWORD") {
    return settingsManager.getAppSettings().mqttPassword;
  } else if (var == "MQTT_ROOTTOPIC") {
    return settingsManager.getAppSettings().mqttRootTopic;
  } else if (var == "NTP_SERVER") {
    return settingsManager.getAppSettings().ntpServer;
  } else if (var == "HA_DISCOVERY") {
    return settingsManager.getAppSettings().haDiscovery ? "checked" : "";
  } else if (var == "HA_DISCOVERY_PREFIX") {
    return settingsManager.getAppSettings().haDiscoveryPrefix;
  } else if (var.startsWith("TOUCH_RING_ACTIVE_COLOR_")) {
    return selectedIf(settingsManager.getAppSettings().touchRingActiveColor, var, "TOUCH_RING_ACTIVE_COLOR_", "selected");
  } else if (var.startsWith("TOUCH_RING_ACTIVE_SEQUENCE_")) {
    return selectedIf(settingsManager.getAppSettings().touchRingActiveSequence, var, "TOUCH_RING_ACTIVE_SEQUENCE_", "checked");
  } else if (var.startsWith("SCAN_COLOR_")) {
    return selectedIf(settingsManager.getAppSettings().scanColor, var, "SCAN_COLOR_", "selected");
  } else if (var.startsWith("MATCH_COLOR_")) {
    return selectedIf(settingsManager.getAppSettings().matchColor, var, "MATCH_COLOR_", "selected");
} else if (var == "RING_ENABLED") {    
    return settingsManager.getRingSettings().ringEnabled ? "checked" : "";
} else if (var == "RING_DURATION") {
    return (String)settingsManager.getRingSettings().ringDuration;
}    
  return String();
}


// send LastMessage to websocket clients
void notifyClients(const String& message) {
  String messageWithTimestamp = "[" + getTimestampString() + "]: " + message;
  Serial.println(messageWithTimestamp);
  addLogMessage(messageWithTimestamp);
  events.send(getLogMessagesAsHtml().c_str(),"message",millis(),1000);
  
  mqttClient.publish((settingsManager.getAppSettings().mqttRootTopic + "/lastLogMessage").c_str(), message.c_str());
}

void updateClientsFingerlist(const String& fingerlist) {
  Serial.println("New fingerlist was sent to clients");
  events.send(fingerlist.c_str(),"fingerlist",millis(),1000);
}


bool doPairing() {
  String newPairingCode = settingsManager.generateNewPairingCode();

  if (fingerManager.setPairingCode(newPairingCode)) {
    AppSettings settings = settingsManager.getAppSettings();
    settings.sensorPairingCode = newPairingCode;
    settings.sensorPairingValid = true;
    settingsManager.saveAppSettings(settings);
    notifyClients("Pairing successful.");
    return true;
  } else {
    notifyClients("Pairing failed.");
    return false;
  }

}


bool checkPairingValid() {
  AppSettings settings = settingsManager.getAppSettings();

   if (!settings.sensorPairingValid) {
     if (settings.sensorPairingCode.isEmpty()) {
       // first boot, do pairing automatically so the user does not have to do this manually
       return doPairing();
     } else {
      Serial.println("Pairing has been invalidated previously.");   
      return false;
     }
   }

  String actualSensorPairingCode = fingerManager.getPairingCode();
  //Serial.println("Awaited pairing code: " + settings.sensorPairingCode);
  //Serial.println("Actual pairing code: " + actualSensorPairingCode);

  if (actualSensorPairingCode.equals(settings.sensorPairingCode))
    return true;
  else {
    if (!actualSensorPairingCode.isEmpty()) { 
      // An empty code means there was a communication problem. So we don't have a valid code, but maybe next read will succeed and we get one again.
      // But here we just got an non-empty pairing code that was different to the awaited one. So don't expect that will change in future until repairing was done.
      // -> invalidate pairing for security reasons
      AppSettings settings = settingsManager.getAppSettings();
      settings.sensorPairingValid = false;
      settingsManager.saveAppSettings(settings);
    }
    return false;
  }
}


bool initWifi() {
  // Connect to Wi-Fi
  WifiSettings wifiSettings = settingsManager.getWifiSettings();
  WiFi.mode(WIFI_STA);
  IPAddress ip, subnet, gateway, dns;
  if (wifiSettings.staticIp && ip.fromString(wifiSettings.ip) && subnet.fromString(wifiSettings.subnet) && gateway.fromString(wifiSettings.gateway)) {
    if (!dns.fromString(wifiSettings.dns))
      dns = gateway;
    WiFi.config(ip, gateway, subnet, dns);
  } else {
    WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE, INADDR_NONE); // DHCP
  }
  WiFi.setHostname(wifiSettings.hostname.c_str()); //define hostname
  // connect to the access point with the strongest signal, not to the first one found (matters with several access points / mesh)
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  // Weak supply (for example a 24 V step-down converter without enough buffering): the radio at full power
  // and without modem sleep can pull the 3.3 V rail down (brownout) and the device restarts in a loop.
  // After a brownout reset the radio runs in a gentle mode (lower transmit power, modem sleep) so the device still comes up.
  bool weakSupply = esp_reset_reason() == ESP_RST_BROWNOUT;
  if (wifiSettings.txPower >= 2) {
    // advanced: fixed maximum transmit power chosen by the user (esp_wifi_set_max_tx_power counts in 0.25 dBm)
    WiFi.setTxPower((wifi_power_t)(wifiSettings.txPower * 4));
  } else if (weakSupply) {
    WiFi.setTxPower(WIFI_POWER_11dBm);
  }
  bool modemSleep = weakSupply || (wifiSettings.txPower >= 2 && wifiSettings.modemSleep);
  if (weakSupply) {
    Serial.println("Restart after brownout: Wi-Fi with modem sleep, check the 3.3 V supply (a 10 uF capacitor at 3V3/GND helps)");
  }
  // powered device: without modem sleep the web interface answers faster and transfers do not stall,
  // with it the radio needs less current and runs cooler
  WiFi.setSleep(modemSleep);
  WiFi.begin(wifiSettings.ssid.c_str(), wifiSettings.password.c_str());
  int counter = 0;
  while (WiFi.status() != WL_CONNECTED) {
    delay(1000);
    Serial.println("Waiting for WiFi connection...");
    counter++;
    if (counter > 30)
      return false;
  }
  Serial.println("Connected!");

  // Print ESP32 Local IP Address
  Serial.println(WiFi.localIP());

  return true;
}

void initWiFiAccessPointForConfiguration() {
  WiFi.softAPConfig(WifiConfigIp, WifiConfigIp, IPAddress(255, 255, 255, 0));
  WiFi.softAP(WifiConfigSsid, WifiConfigPassword);

  // if DNSServer is started with "*" for domain name, it will reply with
  // provided IP to all DNS request
  dnsServer.start(DNS_PORT, "*", WifiConfigIp);

  Serial.print("AP IP address: ");
  Serial.println(WifiConfigIp); 
}


void startWebserver(){
  
  // Initialize SPIFFS
  if(!SPIFFS.begin(true)){
    Serial.println("An Error has occurred while mounting SPIFFS");
    return;
  }

  csrfToken = String(esp_random(), HEX) + String(esp_random(), HEX); // after Wi-Fi is up the random numbers are real

  // Init time by NTP Client
  // SNTP keeps the pointer to the server name, so the strings must outlive this function
  static String ntpTimezone, ntpServerName;
  ntpTimezone = settingsManager.getAppSettings().timezone;
  ntpServerName = settingsManager.getAppSettings().ntpServer;
  configTzTime(ntpTimezone.c_str(), ntpServerName.c_str());
  
  // webserver for normal operating or wifi config?
  if (currentMode == Mode::wificonfig)
  {
    // =================
    // WiFi config mode
    // =================

    webServer.on("/", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!SPIFFS.exists("/wificonfig.html")) {
        request->send(503, "text/plain", "The web interface files are missing. Flash spiffs.bin again (see the README).");
        return;
      }
      request->send(SPIFFS, "/wificonfig.html", String(), false, processor);
    });

    webServer.on("/save", HTTP_GET, [](AsyncWebServerRequest *request){
      if(request->hasArg("hostname"))
      {
        Serial.println("Save wifi config");
        WifiSettings settings = settingsManager.getWifiSettings();
        settings.hostname = request->arg("hostname");
        settings.ssid = request->arg("ssid");
        if (request->arg("password").equals("********")) // password is replaced by wildcards when given to the browser, so if the user didn't changed it, don't save it
          settings.password = settingsManager.getWifiSettings().password; // use the old, already saved, one
        else
          settings.password = request->arg("password");
        settings.staticIp = false; // the config portal is the rescue path: back to DHCP
        settingsManager.saveWifiSettings(settings);
        if (request->hasArg("resetWebPassword")) {
          AppSettings app = settingsManager.getAppSettings();
          app.webPassword = "";
          settingsManager.saveAppSettings(app);
          clearAllAuthSessions();
        }
        shouldReboot = true;
      }
      request->redirect("/");
    });


    webServer.onNotFound([](AsyncWebServerRequest *request){
      AsyncResponseStream *response = request->beginResponseStream("text/html");
      response->printf("<!DOCTYPE html><html><head><title>FingerprintDoorbell</title><meta http-equiv=\"refresh\" content=\"0; url=http://%s\" /></head><body>", WiFi.softAPIP().toString().c_str());
      response->printf("<p>Please configure your WiFi settings <a href='http://%s'>here</a> to connect FingerprintDoorbell to your home network.</p>", WiFi.softAPIP().toString().c_str());
      response->print("</body></html>");
      request->send(response);
    });

  }
  else
  {
    // =======================
    // normal operating mode
    // =======================
    events.onConnect([](AsyncEventSourceClient *client){
      if(client->lastId()){
        Serial.printf("Client reconnected! Last message ID it got was: %u\n", client->lastId());
      }
      //send event with message "ready", id current millis
      // and set reconnect delay to 1 second
      client->send(getLogMessagesAsHtml().c_str(),"message",millis(),1000);
    });
    events.authorizeConnect([](AsyncWebServerRequest *request){
      return isAuthenticated(request);
    });
    webServer.addHandler(&events);

    
    // Route for root / web page
    webServer.on("/", HTTP_GET, [](AsyncWebServerRequest *request){
      serveFile(request, "/app.html", "text/html");
    });

    // Authentication endpoints (POST so passwords never appear in URLs)
    webServer.on("/api/login", HTTP_POST, [](AsyncWebServerRequest *request){
      if (!authEnabled()) {
        sendJson(request, "{\"ok\":true}");
        return;
      }
      unsigned long now = millis();
      if (authLockUntilMs != 0 && (long)(authLockUntilMs - now) > 0) {
        unsigned long secs = ((authLockUntilMs - now) + 999) / 1000;
        AsyncWebServerResponse *res = request->beginResponse(429, "application/json",
            "{\"error\":\"Too many failed attempts. Try again in " + String(secs) + " s.\"}");
        res->addHeader("Cache-Control", "no-store");
        request->send(res);
        return;
      }
      String pw = request->arg("password");
      if (constTimeEq(pw, settingsManager.getAppSettings().webPassword)) {
        authFailedAttempts = 0;
        authLockUntilMs = 0;
        String sid = createAuthSession();
        AsyncWebServerResponse *res = request->beginResponse(200, "application/json", "{\"ok\":true}");
        res->addHeader("Cache-Control", "no-store");
        setSessionCookie(res, sid, false);
        request->send(res);
      } else {
        authFailedAttempts++;
        if (authFailedAttempts >= 5) {
          authLockUntilMs = millis() + 30000ul;
          authFailedAttempts = 0;
        }
        AsyncWebServerResponse *res = request->beginResponse(401, "application/json", "{\"error\":\"Wrong password\"}");
        res->addHeader("Cache-Control", "no-store");
        request->send(res);
      }
    });

    webServer.on("/api/logout", HTTP_POST, [](AsyncWebServerRequest *request){
      clearAuthSession(extractSessionCookie(request));
      AsyncWebServerResponse *res = request->beginResponse(200, "application/json", "{\"ok\":true}");
      res->addHeader("Cache-Control", "no-store");
      setSessionCookie(res, "", true);
      request->send(res);
    });

    webServer.on("/api/auth/password", HTTP_POST, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      bool enable = request->arg("enabled") == "1";
      String pw = request->arg("password");
      AppSettings settings = settingsManager.getAppSettings();
      if (!enable) {
        settings.webPassword = "";
        settingsManager.saveAppSettings(settings);
        clearAllAuthSessions();
        notifyClients("Web interface password protection disabled.");
        AsyncWebServerResponse *res = request->beginResponse(200, "application/json", "{\"ok\":true,\"authEnabled\":false}");
        res->addHeader("Cache-Control", "no-store");
        setSessionCookie(res, "", true);
        request->send(res);
        return;
      }
      if (pw == "********") {
        if (settings.webPassword.isEmpty()) {
          request->send(400, "application/json", "{\"error\":\"password required\"}");
          return;
        }
        sendJson(request, "{\"ok\":true,\"authEnabled\":true}");
        return;
      }
      if (pw.isEmpty()) {
        request->send(400, "application/json", "{\"error\":\"password required\"}");
        return;
      }
      settings.webPassword = pw;
      settingsManager.saveAppSettings(settings);
      clearAllAuthSessions();
      String sid = createAuthSession(); // keep the caller signed in
      notifyClients("Web interface password updated.");
      AsyncWebServerResponse *res = request->beginResponse(200, "application/json", "{\"ok\":true,\"authEnabled\":true}");
      res->addHeader("Cache-Control", "no-store");
      setSessionCookie(res, sid, false);
      request->send(res);
    });

    // JSON API used by the web interface
    webServer.on("/api/status", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!authorized(request)) return;
      sendJson(request, getStatusJson());
    });

    webServer.on("/api/fingerprints", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!authorized(request)) return;
      sendJson(request, fingerManager.getFingerListAsJson());
    });

    webServer.on("/api/settings", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!authorized(request)) return;
      sendJson(request, getSettingsJson());
    });

    // Wi-Fi scan: the first call starts an async scan, later calls return {"running":true} until the result is there
    webServer.on("/api/wifi/scan", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!authorized(request)) return;
      int n = WiFi.scanComplete();
      if (n == WIFI_SCAN_FAILED) {
        WiFi.scanNetworks(true);
        sendJson(request, "{\"running\":true,\"networks\":[]}");
        return;
      }
      if (n == WIFI_SCAN_RUNNING) {
        sendJson(request, "{\"running\":true,\"networks\":[]}");
        return;
      }
      String json = "{\"running\":false,\"networks\":[";
      for (int i = 0; i < n; i++) {
        if (i) json += ",";
        json += "{\"ssid\":\"" + jsonEscape(WiFi.SSID(i)) + "\"";
        json += ",\"rssi\":" + String(WiFi.RSSI(i));
        json += ",\"channel\":" + String(WiFi.channel(i));
        const char* auth = "SECURED";
        switch (WiFi.encryptionType(i)) {
          case WIFI_AUTH_OPEN: auth = "OPEN"; break;
          case WIFI_AUTH_WEP: auth = "WEP"; break;
          case WIFI_AUTH_WPA_PSK: auth = "WPA_PSK"; break;
          case WIFI_AUTH_WPA2_PSK: auth = "WPA2_PSK"; break;
          case WIFI_AUTH_WPA_WPA2_PSK: auth = "WPA_WPA2_PSK"; break;
          case WIFI_AUTH_WPA2_ENTERPRISE: auth = "WPA2_ENTERPRISE"; break;
          default: break;
        }
        json += String(",\"authmode\":\"") + auth + "\"}";
      }
      json += "]}";
      WiFi.scanDelete();
      sendJson(request, json);
    });

    // network settings (restart needed): /network?hostname=..&ssid=..&password=..&staticIp=1&ip=..&subnet=..&gateway=..&dns=..
    webServer.on("/network", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if (!request->hasArg("ssid") || request->arg("ssid").isEmpty()) {
        request->send(400, "application/json", "{\"error\":\"ssid missing\"}");
        return;
      }
      WifiSettings w = settingsManager.getWifiSettings();
      w.ssid = request->arg("ssid");
      if (request->hasArg("password") && request->arg("password") != "********")
        w.password = request->arg("password");
      if (request->hasArg("hostname")) {
        String hostname = request->arg("hostname");
        hostname.trim();
        if (!hostname.isEmpty()) w.hostname = hostname;
      }
      w.staticIp = request->hasArg("staticIp");
      w.ip = request->arg("ip");
      w.subnet = request->arg("subnet");
      w.gateway = request->arg("gateway");
      w.dns = request->arg("dns");
      if (request->hasArg("txPower")) // 0 = automatic
        w.txPower = constrain(request->arg("txPower").toInt(), 0, 20);
      if (request->hasArg("modemSleep"))
        w.modemSleep = request->arg("modemSleep") == "1";
      IPAddress check;
      if (w.staticIp && !(check.fromString(w.ip) && check.fromString(w.subnet) && check.fromString(w.gateway))) {
        request->send(400, "application/json", "{\"error\":\"invalid static IP configuration\"}");
        return;
      }
      settingsManager.saveWifiSettings(w);
      if (!request->hasArg("noReboot")) // the web interface saves other settings right after this and restarts with them
        shouldReboot = true;
      sendJson(request, "{\"ok\":true}");
    });

    // change a LED setting without restart: /api/led?setting=touchRingColor&value=3
    webServer.on("/api/led", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if (request->hasArg("setting") && request->hasArg("value"))
        applyLedSettingValue(request->arg("setting"), request->arg("value").toInt());
      sendJson(request, getSettingsJson());
    });

    // switch ignoreTouchRing / ringEnabled without restart: /api/control?ignoreTouchRing=on
    webServer.on("/api/control", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if (request->hasArg("ignoreTouchRing")) {
        fingerManager.setIgnoreTouchRing(request->arg("ignoreTouchRing") == "on");
        publishControlState();
      }
      if (request->hasArg("ringEnabled"))
        setRingEnabled(request->arg("ringEnabled") == "on");
      sendJson(request, getStatusJson());
    });

    webServer.on("/enroll", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("startEnrollment"))
      {
        enrollId = request->arg("newFingerprintId");
        enrollName = FingerprintManager::limitName(request->arg("newFingerprintName"));
        numIterations = request->arg("newFingerprintIteration");
        fingerManager.enrollAbort = false;
        currentMode = Mode::enroll;
      }
      request->redirect("/");
    });

    // list sensor slots (1-200) that have a template on the sensor but are missing from NVS
    // needs the token: it pauses fingerprint detection while the sensor is read
    webServer.on("/api/finger/unregistered", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if (!fingerManager.connected) {
        sendJson(request, "[]");
        return;
      }
      if (!waitForMaintenanceMode()) {
        request->send(409, "text/plain", "sensor busy, try again");
        return;
      }
      String slots = fingerManager.getUnregisteredSensorSlotsJson();
      currentMode = Mode::scan;
      if (slots.isEmpty()) { // empty = the sensor did not answer, "[]" = nothing to recover
        request->send(502, "text/plain", "could not read the fingerprint list from the sensor");
        return;
      }
      sendJson(request, slots);
    });

    // recover an existing sensor template into the list (NVS) without running enrollment: /api/finger/add?id=1&name=Alice
    webServer.on("/api/finger/add", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      int id = request->arg("id").toInt();
      if (id < 1 || id > 200) {
        request->send(400, "text/plain", "invalid id");
        return;
      }
      if (!fingerManager.connected) {
        request->send(503, "text/plain", "sensor not connected");
        return;
      }
      if (!waitForMaintenanceMode()) {
        request->send(409, "text/plain", "sensor busy, try again");
        return;
      }
      String name = FingerprintManager::limitName(request->arg("name"));
      AddExistingResult res = fingerManager.addExistingFinger(id, name);
      currentMode = Mode::scan;
      if (res == AddExistingResult::notOnSensor) {
        request->send(404, "text/plain", String("No fingerprint found on sensor in slot #") + id);
        return;
      }
      if (res == AddExistingResult::storageFull) {
        request->send(507, "text/plain", "storage full");
        return;
      }
      if (res != AddExistingResult::ok) {
        request->send(400, "text/plain", "could not recover fingerprint");
        return;
      }
      notifyClients(String("Fingerprint #") + id + (name.length() ? " (" + name + ")" : "") + " recovered from the sensor.");
      String list = fingerManager.getFingerListAsJson();
      updateClientsFingerlist(list);
      sendJson(request, list);
    });

    // switch a fingerprint on/off or set its schedule: /api/finger/policy?id=1&enabled=0&scheduled=1&w=31,480,720,0;96,0,0,1
    // w = up to 4 windows "days,from,to,allDay" separated by ";" (days: bit 0 = Monday ... bit 6 = Sunday, times in minutes)
    webServer.on("/api/finger/policy", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      int id = request->arg("id").toInt();
      if (id < 1 || id > 200) {
        request->send(400, "text/plain", "invalid id");
        return;
      }
      FingerPolicy policy = fingerManager.getFingerPolicy(id);
      if (request->hasArg("enabled")) policy.enabled = request->arg("enabled") == "1";
      if (request->hasArg("scheduled")) policy.scheduled = request->arg("scheduled") == "1";
      if (request->hasArg("w")) {
        String w = request->arg("w");
        policy.windowCount = 0;
        int pos = 0;
        while (pos < (int)w.length() && policy.windowCount < MAX_FINGER_WINDOWS) {
          int end = w.indexOf(';', pos);
          if (end < 0) end = w.length();
          int v[4] = {0, 0, 0, 0};
          if (parseInts(w.substring(pos, end), ',', v, 4) >= 3) {
            FingerWindow& win = policy.windows[policy.windowCount++];
            win.days = constrain(v[0], 0, 127);
            win.from = constrain(v[1], 0, 1439);
            win.to = constrain(v[2], 0, 1439);
            win.allDay = v[3] != 0;
          }
          pos = end + 1;
        }
      }
      if (!fingerManager.setFingerPolicy(id, policy)) {
        request->send(507, "text/plain", "storage full");
        return;
      }
      notifyClients(String("Fingerprint #") + id + (policy.scheduled ? String(" follows its schedule (") + policy.windowCount + " time window(s))" : (policy.enabled ? " enabled" : " disabled")));
      sendJson(request, fingerManager.getFingerListAsJson());
    });

    // one-click update from the GitHub release: /api/selfupdate/start?tag=v2.1
    webServer.on("/api/selfupdate/start", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      String error;
      if (currentMode == Mode::enroll) {
        request->send(409, "text/plain", "finish or cancel the enrollment first");
        return;
      }
      if (!selfUpdateStart(request->arg("tag"), error)) {
        request->send(400, "text/plain", error);
        return;
      }
      sendJson(request, "{\"ok\":true}");
    });

    // manual update: POST update.zip (or firmware.bin) to /api/update/upload (the one POST endpoint, it carries a file)
    webServer.on("/api/update/upload", HTTP_POST, [](AsyncWebServerRequest *request){
      if (!isAuthenticated(request)) {
        if (request->_tempObject) { free(request->_tempObject); request->_tempObject = nullptr; }
        request->send(401, "application/json", "{\"authRequired\":true}");
        return;
      }
      if (csrfToken.isEmpty() || request->arg("token") != csrfToken) {
        if (request->_tempObject) { free(request->_tempObject); request->_tempObject = nullptr; }
        request->send(403, "text/plain", "missing or wrong token (read it from /api/status)");
        return;
      }
      String error = request->_tempObject ? String((const char*)request->_tempObject) : String();
      bool ok = selfUpdateUploadFinish(error);
      if (request->_tempObject) { free(request->_tempObject); request->_tempObject = nullptr; }
      if (!ok) { request->send(400, "text/plain", error); return; }
      sendJson(request, "{\"ok\":true}");
      shouldReboot = true;
    }, [](AsyncWebServerRequest *request, String filename, size_t index, uint8_t *data, size_t len, bool final){
      if (request->_tempObject) return; // an earlier chunk failed, skip the rest
      if (!isAuthenticated(request)) { request->_tempObject = strdup("authentication required"); return; }
      if (csrfToken.isEmpty() || request->arg("token") != csrfToken) { request->_tempObject = strdup("missing or wrong token"); return; }
      String error;
      if (index == 0 && currentMode == Mode::enroll) error = "finish or cancel the enrollment first";
      else if (!selfUpdateUploadChunk(filename, index, data, len, final, request->contentLength(), error)) {}
      if (error.length()) request->_tempObject = strdup(error.c_str());
    });
    // how the flash area for names, schedules and settings is used (for the chart on the System page)
    webServer.on("/api/storage", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!authorized(request)) return;
      sendJson(request, fingerManager.storageDetailsJson());
    });

    // cancel a running enrollment (e.g. the dialog was closed)
    webServer.on("/api/enroll/cancel", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if (currentMode == Mode::enroll) fingerManager.enrollAbort = true;
      sendJson(request, "{\"ok\":true}");
    });

    webServer.on("/editFingerprints", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("selectedFingerprint"))
      {
        if(request->hasArg("btnDelete"))
        {
          int id = request->arg("selectedFingerprint").toInt();
          waitForMaintenanceMode();
          fingerManager.deleteFinger(id);
          currentMode = Mode::scan;
          updateClientsFingerlist(fingerManager.getFingerListAsJson());
        }
        else if (request->hasArg("btnRename"))
        {
          int id = request->arg("selectedFingerprint").toInt();
          String newName = FingerprintManager::limitName(request->arg("renameNewName"));
          fingerManager.renameFinger(id, newName);
          updateClientsFingerlist(fingerManager.getFingerListAsJson());
        }
      }
      request->redirect("/");  
    });

    webServer.on("/settings", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("btnSaveSettings"))
      {
        Serial.println("Save settings");
        AppSettings settings = settingsManager.getAppSettings();
        settings.mqttEnabled = request->hasArg("mqttEnabled");
        settings.mqttServer = request->arg("mqtt_server");
        settings.mqttUsername = request->arg("mqtt_username");
        settings.mqttPassword = request->arg("mqtt_password");
        settings.mqttRootTopic = request->arg("mqtt_rootTopic");
        settings.ntpServer = request->arg("ntpServer");
        if (request->hasArg("timezone") && request->arg("timezone").length() > 0) settings.timezone = request->arg("timezone");
        settings.haDiscovery = request->hasArg("haDiscovery");
        settings.haDiscoveryPrefix = request->arg("haDiscoveryPrefix");
        settings.haDiscoveryPrefix.trim();
        if (settings.haDiscoveryPrefix.isEmpty())
          settings.haDiscoveryPrefix = "homeassistant";
        settingsManager.saveAppSettings(settings);
        request->redirect("/");  
        shouldReboot = true;
      } else {
        request->redirect("/#settings");
      }
    });

    webServer.on("/ring", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("btnSaveRing"))
      {
        Serial.println("Save ring settings");
        RingSettings settings = settingsManager.getRingSettings();
        if (request->hasArg("ringEnabled"))
          settings.ringEnabled = request->arg("ringEnabled").equals("on");
        if (request->hasArg("ringDuration"))
          settings.ringDuration = constrain(request->arg("ringDuration").toInt(), 50, 5000);
        settingsManager.saveRingSettings(settings);
        publishControlState();
      }
      request->redirect("/#settings");
    });

    webServer.on("/pairing", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("btnDoPairing"))
      {
        Serial.println("Do (re)pairing");
        doPairing();
        request->redirect("/");  
      } else {
        request->redirect("/#settings");
      }
    });



    webServer.on("/factoryReset", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("btnFactoryReset"))
      {
        notifyClients("Factory reset initiated...");
        
        if (!fingerManager.deleteAll())
          notifyClients("Finger database could not be deleted.");
        
        if (!settingsManager.deleteAppSettings())
          notifyClients("App settings could not be deleted.");

        if (!settingsManager.deleteWifiSettings())
          notifyClients("Wifi settings could not be deleted.");
        
        request->redirect("/");  
        shouldReboot = true;
      } else {
        request->redirect("/#settings");
      }
    });


    webServer.on("/deleteAllFingerprints", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
      if(request->hasArg("btnDeleteAllFingerprints"))
      {
        notifyClients("Deleting all fingerprints...");
        
        if (!fingerManager.deleteAll())
          notifyClients("Finger database could not be deleted.");
        
        request->redirect("/");  
        
      } else {
        request->redirect("/#settings");
      }
    });


    // the old firmware had its update page at /update
    webServer.on("/update", HTTP_GET, [](AsyncWebServerRequest *request){
      request->redirect("/#system/update");
    });

    webServer.onNotFound([](AsyncWebServerRequest *request){
      request->send(404);
    });

    
  } // end normal operating mode


  // common url callbacks
  webServer.on("/reboot", HTTP_GET, [](AsyncWebServerRequest *request){
      if (!trusted(request)) return;
    request->redirect("/");
    shouldReboot = true;
  });

  webServer.on("/style.css", HTTP_GET, [](AsyncWebServerRequest *request){
    serveFile(request, "/style.css", "text/css");
  });

  webServer.on("/app.js", HTTP_GET, [](AsyncWebServerRequest *request){
    serveFile(request, "/app.js", "application/javascript");
  });


  // Start server
  webServer.begin();

  notifyClients("System booted successfully!");

}


// publishes Home Assistant discovery, device status and LED settings
void publishMqttState() {
  const AppSettings settings = settingsManager.getAppSettings();
  publishHomeAssistantDiscovery(mqttClient, settings.haDiscovery, settings.haDiscoveryPrefix, settings.mqttRootTopic,
                                settingsManager.getWifiSettings().hostname, VersionInfo);
  publishDeviceStatus(mqttClient, settings.mqttRootTopic, fingerManager.connected);
  publishAllLedSettings(settings);
  mqttStatusPreviousMillis = millis();
}

// changes an LED setting received over MQTT (Home Assistant select entities)
void applyLedSetting(const String& setting, const String& value) {
  int option = setting.endsWith("Sequence") ? parseLedSequence(value) : parseLedColor(value);
  if (option > 0)
    applyLedSettingValue(setting, option);
}

void mqttCallback(char* topic, byte* message, unsigned int length) {
  Serial.print("Message arrived on topic: ");
  Serial.print(topic);
  Serial.print(". Message: ");
  String messageTemp;
  
  for (int i = 0; i < length; i++) {
    Serial.print((char)message[i]);
    messageTemp += (char)message[i];
  }
  Serial.println();

  // Home Assistant (re)started: announce entities again
  if (String(topic) == settingsManager.getAppSettings().haDiscoveryPrefix + "/status") {
    if (messageTemp == "online")
      publishMqttState();
    return;
  }

  // LED settings from Home Assistant: "<rootTopic>/<setting>/set"
  String ledPrefix = String(settingsManager.getAppSettings().mqttRootTopic) + "/";
  String topicString = String(topic);
  if (topicString.startsWith(ledPrefix) && topicString.endsWith("/set")) {
    applyLedSetting(topicString.substring(ledPrefix.length(), topicString.length() - 4), messageTemp);
    return;
  }

  // Check incomming message for interesting topics
  if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/gong") {
    if (messageTemp == "press") {
      gongRequested = true;
    }
  }
  if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/reboot") {
    if (messageTemp == "press") {
      shouldReboot = true;
    }
  }

  if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/ignoreTouchRing") {
    if(messageTemp == "on"){
      fingerManager.setIgnoreTouchRing(true);
    }
    else if(messageTemp == "off"){
      fingerManager.setIgnoreTouchRing(false);
    }
  }
  if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/ringEnabled") {
              
    if(messageTemp == "on"){
      RingSettings settings = settingsManager.getRingSettings();  
      settings.ringEnabled = true;       
      settingsManager.saveRingSettings(settings);
       notifyClients("ringEnabled is now 'on'");
    }
    else if(messageTemp == "off"){
      RingSettings settings = settingsManager.getRingSettings();  
      settings.ringEnabled = false;       
      settingsManager.saveRingSettings(settings);
      notifyClients("ringEnabled is now 'off'");
    }
  }


  #ifdef CUSTOM_GPIOS
    if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/customOutput1") {
      if(messageTemp == "on"){
        digitalWrite(customOutput1, HIGH); 
      }
      else if(messageTemp == "off"){
        digitalWrite(customOutput1, LOW); 
      }
    }
    if (String(topic) == String(settingsManager.getAppSettings().mqttRootTopic) + "/customOutput2") {
      if(messageTemp == "on"){
        digitalWrite(customOutput2, HIGH); 
      }
      else if(messageTemp == "off"){
        digitalWrite(customOutput2, LOW); 
      }
    }
  #endif  

}

void connectMqttClient() {
  if (!mqttClient.connected() && mqttConfigValid) {
    Serial.print("(Re)connect to MQTT broker...");
    // Attempt to connect
    bool connectResult;
    
    // connect with or witout authentication
    // last will: availability topic (used by Home Assistant to mark all entities as unavailable)
    String lastWillTopic = settingsManager.getAppSettings().mqttRootTopic + "/connection";
    String lastWillMessage = "offline";
    if (settingsManager.getAppSettings().mqttUsername.isEmpty() || settingsManager.getAppSettings().mqttPassword.isEmpty())
      connectResult = mqttClient.connect(settingsManager.getWifiSettings().hostname.c_str(),lastWillTopic.c_str(), 1, true, lastWillMessage.c_str());
    else
      connectResult = mqttClient.connect(settingsManager.getWifiSettings().hostname.c_str(), settingsManager.getAppSettings().mqttUsername.c_str(), settingsManager.getAppSettings().mqttPassword.c_str(), lastWillTopic.c_str(), 1, true, lastWillMessage.c_str());

    if (connectResult) {
      // success
      Serial.println("connected");
      // Retain and ...
      String ignore = fingerManager.getIgnoreTouchRing() ? "on" : "off";
      String ring = settingsManager.getRingSettings().ringEnabled ? "on" : "off";

      mqttClient.publish((settingsManager.getAppSettings().mqttRootTopic + "/ignoreTouchRing").c_str(), ignore.c_str(), true);
      mqttClient.publish((settingsManager.getAppSettings().mqttRootTopic + "/ringEnabled").c_str(), ring.c_str(), true);
      mqttClient.publish((settingsManager.getAppSettings().mqttRootTopic + "/connection").c_str(), "online", true);

      // Home Assistant MQTT auto discovery, device status and LED settings
      publishMqttState();

      // ...Subscribe
      mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/ignoreTouchRing").c_str(), 1); // QoS = 1 (at least once)
      mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/ringEnabled").c_str(), 1); // QoS = 1 (at least once)
      mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/reboot").c_str(), 1); // QoS = 1 (at least once)
      mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/gong").c_str(), 1);
      mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/+/set").c_str(), 1); // LED settings
      mqttClient.subscribe((settingsManager.getAppSettings().haDiscoveryPrefix + "/status").c_str(), 1); // Home Assistant birth message
    
      #ifdef CUSTOM_GPIOS
        mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/customOutput1").c_str(), 1); // QoS = 1 (at least once)
        mqttClient.subscribe((settingsManager.getAppSettings().mqttRootTopic + "/customOutput2").c_str(), 1); // QoS = 1 (at least once)
      #endif



    } else {
      if (mqttClient.state() == 4 || mqttClient.state() == 5) {
        mqttConfigValid = false;
        notifyClients("Failed to connect to MQTT Server: bad credentials or not authorized. Will not try again, please check your settings.");
      } else {
        notifyClients(String("Failed to connect to MQTT Server, rc=") + mqttClient.state() + ", try again in 30 seconds");
      }
    }
  }
}


void doScan()
{
  Match match = fingerManager.scanFingerprint();
  String mqttRootTopic = settingsManager.getAppSettings().mqttRootTopic;
  switch(match.scanResult)
  {
    case ScanResult::noFinger:
      // standard case, occurs every iteration when no finger touchs the sensor
      if (match.scanResult != lastMatch.scanResult) {
        Serial.println("no finger");
        mqttClient.publish((String(mqttRootTopic) + "/ring").c_str(), "off");
        mqttClient.publish((String(mqttRootTopic) + "/matchId").c_str(), "-1");
        mqttClient.publish((String(mqttRootTopic) + "/matchName").c_str(), "");
        mqttClient.publish((String(mqttRootTopic) + "/matchConfidence").c_str(), "-1");
      }
      break; 
    case ScanResult::matchFound:
      notifyClients( String("Match Found: ") + match.matchId + " - " + match.matchName  + " with confidence of " + match.matchConfidence );
      if (match.scanResult != lastMatch.scanResult) {
        lastEventType = "match";
        lastEventName = match.matchName;
        lastEventId = match.matchId;
        lastEventConfidence = match.matchConfidence;
        lastEventTime = getTimestampString();
        if (checkPairingValid()) {
          mqttClient.publish((String(mqttRootTopic) + "/ring").c_str(), "off");
          mqttClient.publish((String(mqttRootTopic) + "/matchId").c_str(), String(match.matchId).c_str());
          mqttClient.publish((String(mqttRootTopic) + "/matchName").c_str(), match.matchName.c_str());
          mqttClient.publish((String(mqttRootTopic) + "/matchConfidence").c_str(), String(match.matchConfidence).c_str());
          Serial.println("MQTT message sent: Open the door!");
        } else {
          notifyClients("Security issue! Match was not sent by MQTT because of invalid sensor pairing! This could potentially be an attack! If the sensor is new or has been replaced by you do a (re)pairing in settings page.");
        }
      }
      delay(3000); // wait some time before next scan to let the LED blink
      break;
    case ScanResult::noMatchFound:
      notifyClients(String("No Match Found (Code ") + match.returnCode + ")");
      if (match.scanResult != lastMatch.scanResult) {
                bool disabledFinger = match.disabledId != 0;
        lastEventType = disabledFinger ? "disabled" : "ring";
        lastEventName = disabledFinger ? match.disabledName : "";
        lastEventId = disabledFinger ? match.disabledId : 0;
        lastEventConfidence = disabledFinger ? match.matchConfidence : 0;
        lastEventTime = getTimestampString();
        if (disabledFinger && mqttClient.connected()) {
          // not retained: every detection is a new event
          String info = "{\"id\":" + String(match.disabledId) + ",\"name\":\"" + jsonEscape(match.disabledName) + "\",\"reason\":\"" + match.disabledReason +
                        "\",\"confidence\":" + String(match.matchConfidence) + ",\"time\":\"" + jsonEscape(lastEventTime) + "\"}";
          mqttClient.publish((String(mqttRootTopic) + "/disabledMatchInfo").c_str(), info.c_str());
          mqttClient.publish((String(mqttRootTopic) + "/disabledMatchName").c_str(), match.disabledName.c_str());
        }
        if(settingsManager.getRingSettings().ringEnabled) {
          digitalWrite(doorbellOutputPin, HIGH);
        }
        
        mqttClient.publish((String(mqttRootTopic) + "/ring").c_str(), "on");
        mqttClient.publish((String(mqttRootTopic) + "/matchId").c_str(), "-1");
        mqttClient.publish((String(mqttRootTopic) + "/matchName").c_str(), "");
        mqttClient.publish((String(mqttRootTopic) + "/matchConfidence").c_str(), "-1");
        Serial.println("MQTT message sent: ring the bell!");
        delay(ringDelayMs());
        digitalWrite(doorbellOutputPin, LOW); 
      } else {
        delay(500); // wait some time before next scan to let the LED blink
      }
      break;
    case ScanResult::error:
      notifyClients(String("ScanResult Error (Code ") + match.returnCode + ")");
      break;
  };
  lastMatch = match;

}

void doEnroll()
{
  int id = enrollId.toInt();
  if (id < 1 || id > 200) {
    notifyClients("Invalid memory slot id '" + enrollId + "'");
    return;
  }

  int iterations = numIterations.toInt();
  if (iterations < 1 || iterations > 5) {
    notifyClients("Invalid iterations '" + numIterations + "'");
    return;
  }

  NewFinger finger = fingerManager.enrollFinger(id, iterations, enrollName);
  if (fingerManager.enrollAbort) {
    fingerManager.enrollAbort = false;
    notifyClients("Enrollment failed. Cancelled.");
  } else if (finger.enrollResult == EnrollResult::ok) {
    notifyClients("Enrollment successfull. You can now use your new finger for scanning.");
    updateClientsFingerlist(fingerManager.getFingerListAsJson());
  }  else if (finger.enrollResult == EnrollResult::error) {
    notifyClients(String("Enrollment failed. (Code ") + finger.returnCode + ")");
  }
}



// splits "host" or "host:port" into hostname and port (default 1883)
void splitHostAndPort(const String& serverConfig, String& hostname, uint16_t& port) {
  int positionOfColon = serverConfig.indexOf(':');
  if (positionOfColon >= 0) {
    hostname = serverConfig.substring(0, positionOfColon);
    long parsedPort = serverConfig.substring(positionOfColon + 1).toInt();
    port = (parsedPort > 0 && parsedPort <= 65535) ? parsedPort : 1883;
  } else {
    hostname = serverConfig;
    port = 1883;
  }
}

void reboot()
{
  notifyClients("System is rebooting now...");
  delay(1000);
    
  mqttClient.disconnect();
  espClient.stop();
  dnsServer.stop();
  webServer.end();
  WiFi.disconnect();
  ESP.restart();
}


void setup()
{
  // open serial monitor for debug infos
  Serial.begin(115200);
  while (!Serial);  // For Yun/Leo/Micro/Zero/...
  delay(100);

  // initialize GPIOs
  pinMode(doorbellOutputPin, OUTPUT); 
  #ifdef CUSTOM_GPIOS
    pinMode(customOutput1, OUTPUT); 
    pinMode(customOutput2, OUTPUT); 
    pinMode(customInput1, INPUT_PULLDOWN);
    pinMode(customInput2, INPUT_PULLDOWN);
  #endif  

  settingsManager.loadWifiSettings();
  settingsManager.loadAppSettings();
  settingsManager.loadRingSettings();

  fingerManager.connect();
  
  if (!checkPairingValid())
    notifyClients("Security issue! Pairing with sensor is invalid. This could potentially be an attack! If the sensor is new or has been replaced by you do a (re)pairing in settings page. MQTT messages regarding matching fingerprints will not been sent until pairing is valid again.");

  if (fingerManager.isFingerOnSensor() || !settingsManager.isWifiConfigured())
  {
    // ring touched during startup or no wifi settings stored -> wifi config mode
    currentMode = Mode::wificonfig;
    Serial.println("Started WiFi-Config mode");
    fingerManager.setLedRingWifiConfig();
    initWiFiAccessPointForConfiguration();
    startWebserver();

  } else {
    Serial.println("Started normal operating mode");
    currentMode = Mode::scan;
    if (initWifi()) {
      startWebserver();
      if (!settingsManager.getAppSettings().mqttEnabled) {
        mqttConfigValid = false; // MQTT switched off
      } else if (settingsManager.getAppSettings().mqttServer.isEmpty()) {
        mqttConfigValid = false;
        notifyClients("Error: No MQTT Broker is configured! Please go to settings and enter your server URL + user credentials.");
      } else {
        delay(5000);
        String mqttHostname;
        uint16_t mqttPort;
        splitHostAndPort(settingsManager.getAppSettings().mqttServer, mqttHostname, mqttPort);

        IPAddress mqttServerIp;
        if (WiFi.hostByName(mqttHostname.c_str(), mqttServerIp))
        {
          mqttConfigValid = true;
          Serial.println("IP used for MQTT server: " + mqttServerIp.toString() + ":" + String(mqttPort));
          mqttClient.setServer(mqttServerIp , mqttPort);
          mqttClient.setBufferSize(1280); // default (256 bytes) is too small for Home Assistant discovery messages
          mqttClient.setCallback(mqttCallback);
          connectMqttClient();
        }
        else {
          mqttConfigValid = false;
          notifyClients("MQTT Server '" + settingsManager.getAppSettings().mqttServer + "' not found. Please check your settings.");
        }
      }
      if (fingerManager.connected) {
        const AppSettings& s = settingsManager.getAppSettings();
        configLedRingFromSettings(s);
        fingerManager.setLedRingReady();
      }
      else
        fingerManager.setLedRingError();
    }  else {
      fingerManager.setLedRingError();
      shouldReboot = true;
    }

  }
  
}

void loop()
{
  // shouldReboot flag for supporting reboot through webui
  if (shouldReboot) {
    reboot();
  }

  // one-click update runs in its own task, keep the sensor and the rest quiet meanwhile
  if (selfUpdateRunning()) {
    delay(50);
    return;
  }

  // manual gong from Home Assistant (rings even if the automatic gong is disabled)
  if (gongRequested) {
    gongRequested = false;
    notifyClients("Gong triggered manually");
    digitalWrite(doorbellOutputPin, HIGH);
    delay(ringDelayMs());
    digitalWrite(doorbellOutputPin, LOW);
  }
  
  // Reconnect handling
  if (currentMode != Mode::wificonfig)
  {
    unsigned long currentMillis = millis();
    // reconnect WiFi if down for 30s
    if ((WiFi.status() != WL_CONNECTED) && (currentMillis - wifiReconnectPreviousMillis >= 30000ul)) {
      Serial.println("Reconnecting to WiFi...");
      WiFi.disconnect();
      WiFi.reconnect();
      wifiReconnectPreviousMillis = currentMillis;
    }

    // weak signal for a longer time: reconnect, the scan on connect picks the strongest access point
    // (if this one is the strongest the device simply connects to it again; at most once in 30 minutes, never during an update or enrollment)
    if (WiFi.status() == WL_CONNECTED && WiFi.RSSI() < wifiWeakRssi) {
      if (wifiWeakSince == 0) wifiWeakSince = currentMillis ? currentMillis : 1;
      if (currentMillis - wifiWeakSince >= wifiWeakMillis
          && (wifiRoamPreviousMillis == 0 || currentMillis - wifiRoamPreviousMillis >= wifiRoamPauseMillis)
          && currentMode == Mode::scan && !selfUpdateRunning()) {
        Serial.printf("Wi-Fi signal weak (%d dBm) for a while, reconnecting to look for a stronger access point\n", WiFi.RSSI());
        WiFi.disconnect();
        WiFi.reconnect();
        wifiRoamPreviousMillis = currentMillis ? currentMillis : 1;
        wifiWeakSince = 0;
      }
    } else {
      wifiWeakSince = 0;
    }

    // reconnect mqtt if down
    if (settingsManager.getAppSettings().mqttEnabled && !settingsManager.getAppSettings().mqttServer.isEmpty()) {
      if (!mqttClient.connected() && (currentMillis - mqttReconnectPreviousMillis >= 30000ul)) {
        connectMqttClient();
        mqttReconnectPreviousMillis = currentMillis;
      }
      mqttClient.loop();

      // publish uptime, wifi signal etc. periodically
      if (mqttClient.connected() && (currentMillis - mqttStatusPreviousMillis >= mqttStatusIntervalMillis)) {
        publishDeviceStatus(mqttClient, settingsManager.getAppSettings().mqttRootTopic, fingerManager.connected);
        mqttStatusPreviousMillis = currentMillis;
      }
    }
  }


  // the LED ring shows when the hardware gong is disabled, no matter where the setting was changed (web, MQTT)
  if (fingerManager.setGongEnabled(settingsManager.getRingSettings().ringEnabled) && currentMode == Mode::scan && fingerManager.connected)
    fingerManager.setLedRingReady();

  // do the actual loop work
  switch (currentMode)
  {
  case Mode::scan:
    if (fingerManager.connected)
      doScan();
    break;
  
  case Mode::enroll:
    doEnroll();
    currentMode = Mode::scan; // switch back to scan mode after enrollment is done
    break;
  
  case Mode::wificonfig:
    dnsServer.processNextRequest(); // used for captive portal redirect
    break;

  case Mode::maintenance:
    // do nothing, give webserver exclusive access to sensor (not thread-safe for concurrent calls)
    break;

  }

  // enter maintenance mode (no continous scanning) if requested
  if (needMaintenanceMode)
    currentMode = Mode::maintenance;

  #ifdef CUSTOM_GPIOS
    // read custom inputs and publish by MQTT
    bool i1;
    bool i2;
    i1 = (digitalRead(customInput1) == HIGH);
    i2 = (digitalRead(customInput2) == HIGH);

    String mqttRootTopic = settingsManager.getAppSettings().mqttRootTopic;
    if (i1 != customInput1Value) {
        if (i1)
          mqttClient.publish((String(mqttRootTopic) + "/customInput1").c_str(), "on");      
        else
          mqttClient.publish((String(mqttRootTopic) + "/customInput1").c_str(), "off");      
    }

    if (i2 != customInput2Value) {
        if (i2)
          mqttClient.publish((String(mqttRootTopic) + "/customInput2").c_str(), "on");      
        else
          mqttClient.publish((String(mqttRootTopic) + "/customInput2").c_str(), "off");  
    }

    customInput1Value = i1;
    customInput2Value = i2;

  #endif  

}

