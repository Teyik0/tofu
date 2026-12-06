#include <node_api.h>
#include <boost/asio/post.hpp>
#include <boost/asio/ip/v6_only.hpp>
#include <libtorrent/peer_class_type_filter.hpp>
#include <boost/json.hpp>
#include <libtorrent/session.hpp>
#include <libtorrent/session_params.hpp>
#include <libtorrent/session_stats.hpp>
#include <libtorrent/alert_types.hpp>
#include <libtorrent/add_torrent_params.hpp>
#include <libtorrent/create_torrent.hpp>
#include <libtorrent/disk_interface.hpp>
#include <libtorrent/disk_buffer_holder.hpp>
#include <libtorrent/download_priority.hpp>
#include <libtorrent/hex.hpp>
#include <libtorrent/ip_filter.hpp>
#include <libtorrent/extensions.hpp>
#include <libtorrent/peer_connection_handle.hpp>
#include <libtorrent/magnet_uri.hpp>
#include <libtorrent/load_torrent.hpp>
#include <libtorrent/peer_info.hpp>
#include <libtorrent/pread_disk_io.hpp>
#include <libtorrent/read_resume_data.hpp>
#include <libtorrent/settings_pack.hpp>
#include <libtorrent/torrent_info.hpp>
#include <libtorrent/torrent_status.hpp>
#include <libtorrent/version.hpp>
#include <libtorrent/write_resume_data.hpp>
#include <algorithm>
#include <atomic>
#include <random>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace lt = libtorrent;
namespace json = boost::json;
namespace fs = std::filesystem;

static std::string text(json::object const& o, char const* key, std::string fallback = {}) {
  auto const* value = o.if_contains(key);
  if (!value || value->is_null()) return fallback;
  if (!value->is_string()) throw std::invalid_argument(std::string(key) + " must be a string");
  return std::string(value->as_string());
}
static bool boolean(json::object const& o, char const* key, bool fallback = false) {
  auto const* value = o.if_contains(key);
  if (!value || value->is_null()) return fallback;
  if (!value->is_bool()) throw std::invalid_argument(std::string(key) + " must be a boolean");
  return value->as_bool();
}
static int number(json::object const& o, char const* key, int fallback = 0) {
  auto const* value = o.if_contains(key);
  if (!value || value->is_null()) return fallback;
  auto const number = value->to_number<std::int64_t>();
  if (number < INT_MIN || number > INT_MAX) throw std::invalid_argument(std::string(key) + " is out of range");
  return int(number);
}
static std::string base64(char const* data, std::size_t size) {
  static constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string result;
  result.reserve((size + 2) / 3 * 4);
  for (std::size_t i = 0; i < size; i += 3) {
    unsigned const value = (unsigned(static_cast<unsigned char>(data[i])) << 16)
      | (i + 1 < size ? unsigned(static_cast<unsigned char>(data[i + 1])) << 8 : 0)
      | (i + 2 < size ? unsigned(static_cast<unsigned char>(data[i + 2])) : 0);
    result += alphabet[(value >> 18) & 63]; result += alphabet[(value >> 12) & 63];
    result += i + 1 < size ? alphabet[(value >> 6) & 63] : '=';
    result += i + 2 < size ? alphabet[value & 63] : '=';
  }
  return result;
}
static std::vector<char> unbase64(std::string const& value) {
  if (value.size() % 4 != 0 || value.size() > 32 * 1024 * 1024) throw std::invalid_argument("Invalid base64 data size");
  std::vector<char> result;
  result.reserve(value.size() / 4 * 3);
  unsigned buffer = 0; int bits = 0; bool padded = false;
  for (char c : value) {
    if (c == '=') { padded = true; continue; }
    if (padded) throw std::invalid_argument("Invalid base64 padding");
    int digit = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26
      : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
    if (digit < 0) throw std::invalid_argument("Invalid base64 data");
    buffer = (buffer << 6) | unsigned(digit); bits += 6;
    if (bits >= 8) { bits -= 8; result.push_back(char((buffer >> bits) & 255)); }
  }
  return result;
}
static std::string hash_text(lt::sha1_hash const& hash) {
  constexpr char digits[] = "0123456789abcdef"; std::string result(40, '0');
  for (int i = 0; i < 20; ++i) { unsigned const byte = static_cast<unsigned char>(hash[i]); result[std::size_t(i * 2)] = digits[byte >> 4]; result[std::size_t(i * 2 + 1)] = digits[byte & 15]; }
  return result;
}

class GuardedDisk;
struct FlushResult { std::string id; std::string request; std::string error; };
struct ReadonlyRegistry {
  std::mutex mutex;
  std::set<std::string> entries;
  std::map<std::string, int> active;
  GuardedDisk* disk = nullptr;
  lt::io_context* io = nullptr;
  std::vector<FlushResult> flushed;
};
static std::string storage_key(std::string const& path, lt::sha1_hash const& hash) {
  return fs::path(path).lexically_normal().string() + '\n' + hash_text(hash);
}

// Public disk-interface extension: shared source files are never initialized or mutated.
class GuardedDisk final : public lt::disk_interface {
  struct Storage { lt::storage_holder owner; bool readOnly; std::string key; };
  std::unique_ptr<lt::disk_interface> disk;
  lt::io_context& io;
  std::shared_ptr<ReadonlyRegistry> registry;
  std::map<lt::storage_index_t, Storage> stores;
  bool readonly(lt::storage_index_t id) const { auto const found = stores.find(id); return found != stores.end() && found->second.readOnly; }
  static lt::storage_error denied() { return lt::storage_error(lt::error_code(boost::system::errc::permission_denied, boost::system::generic_category()), lt::operation_t::file_write); }
public:
  GuardedDisk(lt::io_context& context, lt::settings_interface const& settings, lt::counters& counters, std::shared_ptr<ReadonlyRegistry> records)
    : disk(lt::pread_disk_io_constructor(context, settings, counters)), io(context), registry(std::move(records)) {
    std::lock_guard<std::mutex> lock(registry->mutex); registry->disk = this; registry->io = &io;
  }
  ~GuardedDisk() override {
    std::lock_guard<std::mutex> lock(registry->mutex); registry->disk = nullptr; registry->io = nullptr;
  }
  // Invoked on the session I/O thread while the registry pins this disk adapter.
  void flush(std::string const& key, FlushResult request) {
    for (auto const& storage : stores) if (storage.second.key == key) {
      disk->async_release_files(storage.first, [records = registry, context = &io, request = std::move(request)]() mutable {
        // post() never invokes inline, including when the backend completes synchronously.
        boost::asio::post(*context, [records, request = std::move(request)]() mutable {
          std::lock_guard<std::mutex> lock(records->mutex); records->flushed.push_back(std::move(request));
        });
      });
      disk->submit_jobs(); return;
    }
    request.error = "The torrent storage is closed"; registry->flushed.push_back(std::move(request));
  }
  lt::storage_holder new_torrent(lt::storage_params const& p, std::shared_ptr<void> const& torrent) override {
    bool readOnly;
    { std::lock_guard<std::mutex> lock(registry->mutex); readOnly = registry->entries.count(storage_key(std::string(p.path), p.info_hash)) != 0; }
    auto owner = disk->new_torrent(p, torrent); auto const id = lt::storage_index_t(owner);
    auto const key = storage_key(std::string(p.path), p.info_hash);
    stores.emplace(id, Storage{std::move(owner), readOnly, key});
    { std::lock_guard<std::mutex> lock(registry->mutex); ++registry->active[key]; }
    return {id, *this};
  }
  void remove_torrent(lt::storage_index_t id) override {
    auto found = stores.find(id); if (found == stores.end()) return;
    auto const key = found->second.key;
    found->second.owner.reset(); stores.erase(found);
    std::lock_guard<std::mutex> lock(registry->mutex);
    auto active = registry->active.find(key); if (active != registry->active.end() && --active->second == 0) { registry->active.erase(active); registry->entries.erase(key); }
  }
  void async_read(lt::storage_index_t id, lt::peer_request const& r, std::function<void(lt::disk_buffer_holder, lt::storage_error const&)> h, lt::disk_job_flags_t f) override { disk->async_read(id, r, std::move(h), f); }
  bool async_write(lt::storage_index_t id, lt::peer_request const& r, char const* b, std::shared_ptr<lt::disk_observer> observer, std::function<void(lt::storage_error const&)> h, lt::disk_job_flags_t f) override {
    if (!readonly(id)) return disk->async_write(id, r, b, std::move(observer), std::move(h), f);
    boost::asio::post(io, [h = std::move(h)] { h(denied()); }); return false;
  }
  void async_hash(lt::storage_index_t id, lt::piece_index_t piece, lt::span<lt::sha256_hash> v2, lt::disk_job_flags_t f, std::function<void(lt::piece_index_t, lt::sha1_hash const&, lt::storage_error const&)> h) override { disk->async_hash(id, piece, v2, f, std::move(h)); }
  void async_hash2(lt::storage_index_t id, lt::piece_index_t piece, int offset, lt::disk_job_flags_t f, std::function<void(lt::piece_index_t, lt::sha256_hash const&, lt::storage_error const&)> h) override { disk->async_hash2(id, piece, offset, f, std::move(h)); }
  void async_move_storage(lt::storage_index_t id, std::string path, lt::move_flags_t f, std::function<void(lt::status_t, std::string const&, lt::storage_error const&)> h) override {
    if (!readonly(id)) { disk->async_move_storage(id, std::move(path), f, std::move(h)); return; }
    boost::asio::post(io, [h = std::move(h), path = std::move(path)] { h(lt::disk_status::fatal_disk_error, path, denied()); });
  }
  void async_release_files(lt::storage_index_t id, std::function<void()> h) override { disk->async_release_files(id, std::move(h)); }
  void async_check_files(lt::storage_index_t id, lt::add_torrent_params const* resume, lt::aux::vector<std::string, lt::file_index_t> links, std::function<void(lt::status_t, lt::storage_error const&)> h) override {
    if (!readonly(id)) { disk->async_check_files(id, resume, std::move(links), std::move(h)); return; }
    // Full hashing uses upstream read operations; it must not initialize or resize storage.
    boost::asio::post(io, [h = std::move(h)] { h(lt::disk_status::need_full_check, {}); });
  }
  void async_stop_torrent(lt::storage_index_t id, std::function<void()> h) override { disk->async_stop_torrent(id, std::move(h)); }
  void async_rename_file(lt::storage_index_t id, lt::file_index_t index, std::string name, std::function<void(std::string const&, lt::file_index_t, lt::storage_error const&)> h) override {
    if (!readonly(id)) { disk->async_rename_file(id, index, std::move(name), std::move(h)); return; }
    boost::asio::post(io, [h = std::move(h), name = std::move(name), index] { h(name, index, denied()); });
  }
  void async_delete_files(lt::storage_index_t id, lt::remove_flags_t flags, std::function<void(lt::storage_error const&)> h) override {
    if (!readonly(id)) { disk->async_delete_files(id, flags, std::move(h)); return; }
    boost::asio::post(io, [h = std::move(h)] { h(denied()); });
  }
  void async_set_file_priority(lt::storage_index_t id, lt::aux::vector<lt::download_priority_t, lt::file_index_t> priorities, std::function<void(lt::storage_error const&, lt::aux::vector<lt::download_priority_t, lt::file_index_t>)> h) override {
    if (!readonly(id)) { disk->async_set_file_priority(id, std::move(priorities), std::move(h)); return; }
    boost::asio::post(io, [h = std::move(h), p = std::move(priorities)] { h({}, p); });
  }
  void async_clear_piece(lt::storage_index_t id, lt::piece_index_t p, std::function<void(lt::piece_index_t)> h) override { disk->async_clear_piece(id, p, std::move(h)); }
  void update_stats_counters(lt::counters& counters) const override { disk->update_stats_counters(counters); }
  std::vector<lt::open_file_state> get_status(lt::storage_index_t id) const override { return disk->get_status(id); }
  void abort(bool wait) override { disk->abort(wait); }
  void submit_jobs() override { disk->submit_jobs(); }
  void settings_updated() override { disk->settings_updated(); }
};

struct RatePolicy { std::atomic<int> download{-1}; std::atomic<int> upload{-1}; };
class RatePeer final : public lt::peer_plugin {
  lt::peer_connection_handle connection;
  std::shared_ptr<RatePolicy> local, global;
  bool blocked_upload() const { return local->upload == 0 || global->upload == 0; }
public:
  RatePeer(lt::peer_connection_handle peer, std::shared_ptr<RatePolicy> own, std::shared_ptr<RatePolicy> session)
    : connection(std::move(peer)), local(std::move(own)), global(std::move(session)) {}
  bool on_request(lt::peer_request const&) override {
    if (!blocked_upload()) return false;
    connection.choke_this_peer(); return false;
  }
  bool write_request(lt::peer_request const&) override { return local->download == 0 || global->download == 0; }
  void tick() override {
    if (blocked_upload()) connection.choke_this_peer();
    else if (connection.is_choked()) connection.maybe_unchoke_this_peer();
  }
};
class RateTorrent final : public lt::torrent_plugin {
  std::shared_ptr<RatePolicy> local, global;
public:
  RateTorrent(std::shared_ptr<RatePolicy> own, std::shared_ptr<RatePolicy> session) : local(std::move(own)), global(std::move(session)) {}
  std::shared_ptr<lt::peer_plugin> new_connection(lt::peer_connection_handle const& peer) override { return std::make_shared<RatePeer>(peer, local, global); }
};
struct Torrent {
  std::string id;
  json::object options;
  lt::torrent_handle handle;
  std::shared_ptr<lt::torrent_info const> metadata;
  std::string metadataBytes;
  std::vector<std::string> urlSeeds;
  std::vector<std::string> httpSeeds;
  bool metadataSent = false;
  bool filesSent = false;
  std::set<std::string> rtcPeers;
  std::string previousPieceBits;
  std::string quarantine;
  bool admitted = false;
  bool admitting = false;
  bool removing = false;
  bool removed = false;
  std::string storageKey;
  std::chrono::steady_clock::time_point nextDhtLookup{};
  std::map<std::string, std::pair<int, int>> ranges;
  std::vector<lt::tcp::endpoint> pendingPeers;
  std::shared_ptr<RatePolicy> rates = std::make_shared<RatePolicy>();
  std::shared_ptr<RatePolicy> globalRates;
};
struct Context {
  std::unique_ptr<lt::session> session;
  std::unique_ptr<lt::session> dhtSession;
  std::map<std::string, std::unique_ptr<Torrent>> torrents;
  std::shared_ptr<ReadonlyRegistry> registry = std::make_shared<ReadonlyRegistry>();
  json::array events;
  json::array peerErrors;
  json::object options;
  std::atomic<bool> closing{false};
  std::mutex shutdownMutex;
  int dhtNodes = 0;
  std::map<std::string, int> dhtTables;
  std::map<std::string, int> metricIndices;
  std::vector<std::int64_t> counters;
  std::shared_ptr<RatePolicy> rates = std::make_shared<RatePolicy>();
  ~Context() { shutdown(); }
  void shutdown() {
    std::lock_guard<std::mutex> lock(shutdownMutex);
    dhtSession.reset();
    session.reset();
    for (auto const& item : torrents) if (!item.second->quarantine.empty()) { std::error_code ignored; fs::remove_all(item.second->quarantine, ignored); }
    torrents.clear();
  }
};
struct Holder { std::shared_ptr<Context> context; };

static std::string read_napi_string(napi_env env, napi_value value) {
  std::size_t size = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &size) != napi_ok || size > 48 * 1024 * 1024) throw std::invalid_argument("Invalid native JSON string");
  std::string result(size + 1, '\0');
  napi_get_value_string_utf8(env, value, result.data(), result.size(), &size); result.resize(size); return result;
}
static napi_value string_value(napi_env env, std::string const& value) { napi_value result; napi_create_string_utf8(env, value.data(), value.size(), &result); return result; }
static napi_value undefined(napi_env env) { napi_value value; napi_get_undefined(env, &value); return value; }
static Holder* holder(napi_env env, napi_value value) {
  void* pointer = nullptr;
  if (napi_get_value_external(env, value, &pointer) != napi_ok || !pointer) throw std::invalid_argument("Invalid libtorrent session");
  return static_cast<Holder*>(pointer);
}
static Context& context(napi_env env, napi_value value) {
  auto* owner = holder(env, value);
  if (!owner->context || owner->context->closing || !owner->context->session) throw std::runtime_error("The libtorrent session is closed");
  return *owner->context;
}
static void cleanup(void* pointer) { auto* owner = static_cast<Holder*>(pointer); if (owner->context) { owner->context->closing = true; owner->context->shutdown(); } }
static void finalize(napi_env env, void* pointer, void*) { napi_remove_env_cleanup_hook(env, cleanup, pointer); delete static_cast<Holder*>(pointer); }

// Reserve one port across the requested TCP/UDP families before handing it to libtorrent.
static int select_listen_port(std::string const& address) {
  std::mt19937 random(std::random_device{}());
  for (int attempt = 0; attempt < 16; ++attempt) {
    try {
      boost::asio::io_context io;
      lt::error_code error;
      bool const ipv6 = address.find(':') != std::string::npos;
      lt::tcp::acceptor first(io); first.open(ipv6 ? lt::tcp::v6() : lt::tcp::v4());
      if (ipv6) first.set_option(boost::asio::ip::v6_only(true));
      // Windows can hand the same denied port back to bind(0); retries use random ports below the
      // ephemeral ranges (Linux 32768, macOS and Windows 49152) instead.
      auto const candidate = attempt == 0 ? 0 : 20000 + int(random() % 12000);
      first.bind(lt::tcp::endpoint(lt::make_address(address.empty() ? "0.0.0.0" : address), std::uint16_t(candidate)));
      int const port = first.local_endpoint().port();
      lt::udp::socket udp(io); udp.open(ipv6 ? lt::udp::v6() : lt::udp::v4());
      if (ipv6) udp.set_option(boost::asio::ip::v6_only(true));
      udp.bind(lt::udp::endpoint(lt::make_address(address.empty() ? "0.0.0.0" : address), std::uint16_t(port)));
      if (address.empty()) {
        lt::tcp::acceptor six(io); six.open(lt::tcp::v6(), error);
        if (!error) {
          six.set_option(boost::asio::ip::v6_only(true)); six.bind({lt::address_v6::any(), std::uint16_t(port)});
          lt::udp::socket sixUdp(io); sixUdp.open(lt::udp::v6()); sixUdp.set_option(boost::asio::ip::v6_only(true)); sixUdp.bind({lt::address_v6::any(), std::uint16_t(port)});
        }
      }
      return port;
    } catch (boost::system::system_error const& error) {
      // A free TCP port may already be occupied by UDP or the other address family; Windows
      // reports a port held exclusively by another process as access denied (WSAEACCES).
      bool const occupied = error.code() == boost::asio::error::address_in_use ||
                            error.code() == boost::asio::error::access_denied;
      if (!occupied || attempt == 15) throw;
    }
  }
  throw std::runtime_error("Unable to reserve a torrent listening port");
}
static bool allowed_tracker(Context const& ctx, std::string const& input) {
  auto url = input; auto const colon = url.find(':'); for (std::size_t i = 0; i < colon && i < url.size(); ++i) url[i] = char(std::tolower(static_cast<unsigned char>(url[i])));
  auto const* value = ctx.options.if_contains("proxy");
  std::string const type = value && value->is_object() ? text(value->as_object(), "type", "none") : "none";
  bool const restricted = type != "none" || !text(ctx.options, "bindAddress").empty();
  if (restricted && (url.rfind("ws:", 0) == 0 || url.rfind("wss:", 0) == 0)) return false;
  return type != "http" || url.rfind("udp:", 0) != 0;
}
static lt::settings_pack settings(json::object const& o) {
  lt::settings_pack pack;
  auto const address = text(o, "bindAddress"); int const requestedPort = number(o, "listenPort");
  int const port = requestedPort == 0 ? select_listen_port(address) : requestedPort;
  auto const* proxyValue = o.if_contains("proxy");
  json::object const proxy = proxyValue && proxyValue->is_object() ? proxyValue->as_object() : json::object{};
  std::string const proxyType = text(proxy, "type", "none"); bool const restricted = proxyType != "none";
  std::string interfaces;
  if (address.empty()) interfaces = "0.0.0.0:" + std::to_string(port) + ",[::]:" + std::to_string(port);
  else interfaces = (address.find(':') != std::string::npos ? "[" + address + "]" : address) + ":" + std::to_string(port);
  pack.set_str(lt::settings_pack::listen_interfaces, interfaces);
  pack.set_str(lt::settings_pack::outgoing_interfaces, address);
  pack.set_bool(lt::settings_pack::enable_dht, boolean(o, "dht", true) && proxyType != "http");
  pack.set_bool(lt::settings_pack::enable_lsd, boolean(o, "lsd", true) && !restricted && address.empty());
  pack.set_bool(lt::settings_pack::enable_upnp, boolean(o, "natUpnp", true) && !restricted && address.empty());
  pack.set_bool(lt::settings_pack::enable_natpmp, boolean(o, "natPmp", true) && !restricted && address.empty());
  pack.set_bool(lt::settings_pack::enable_outgoing_utp, boolean(o, "utp") && proxyType != "http");
  pack.set_bool(lt::settings_pack::enable_incoming_utp, boolean(o, "utp") && proxyType != "http");
  pack.set_bool(lt::settings_pack::enable_outgoing_tcp, boolean(o, "enableOutgoingTcp", true));
  pack.set_bool(lt::settings_pack::enable_incoming_tcp, boolean(o, "enableIncomingTcp", true) && !restricted);
  pack.set_bool(lt::settings_pack::allow_multiple_connections_per_ip, true);
  pack.set_int(lt::settings_pack::allowed_fast_set_size, 0);
  pack.set_bool(lt::settings_pack::use_dht_as_fallback, false);
  pack.set_int(lt::settings_pack::connections_limit, number(o, "maxConnections", 80));
  pack.set_int(lt::settings_pack::alert_mask, int(static_cast<std::uint32_t>(lt::alert_category::all)));
  pack.set_int(lt::settings_pack::alert_queue_size, 10'000);
  pack.set_int(lt::settings_pack::stop_tracker_timeout, 1);
  pack.set_int(lt::settings_pack::max_retry_port_bind, 0);
  pack.set_bool(lt::settings_pack::listen_system_port_fallback, false);
  pack.set_str(lt::settings_pack::user_agent, text(o, "userAgent", "Tofu/libtorrent"));
  pack.set_str(lt::settings_pack::peer_fingerprint, "-TF0290-");
  auto const encryption = text(o, "encryption", "preferred");
  int const policy = encryption == "required" ? lt::settings_pack::pe_forced : encryption == "disabled" ? lt::settings_pack::pe_disabled : lt::settings_pack::pe_enabled;
  pack.set_int(lt::settings_pack::in_enc_policy, policy); pack.set_int(lt::settings_pack::out_enc_policy, policy);
  pack.set_int(lt::settings_pack::allowed_enc_level, encryption == "required" ? lt::settings_pack::pe_rc4 : lt::settings_pack::pe_both);
  pack.set_bool(lt::settings_pack::prefer_rc4, true);
  if (o.if_contains("announcePort")) pack.set_int(lt::settings_pack::announce_port, number(o, "announcePort"));
  pack.set_bool(lt::settings_pack::socks5_udp_send_local_ep, true);
  if (o.if_contains("stunServer")) pack.set_str(lt::settings_pack::webtorrent_stun_server, text(o, "stunServer"));
  if (auto const* nodes = o.if_contains("dhtBootstrapNodes")) pack.set_str(lt::settings_pack::dht_bootstrap_nodes, std::string(nodes->as_string()));
  if (restricted) {
    bool const credentials = !text(proxy, "username").empty() || !text(proxy, "password").empty();
    pack.set_int(lt::settings_pack::proxy_type, proxyType == "socks5" ? (credentials ? lt::settings_pack::socks5_pw : lt::settings_pack::socks5) : (credentials ? lt::settings_pack::http_pw : lt::settings_pack::http));
    pack.set_str(lt::settings_pack::proxy_hostname, text(proxy, "host")); pack.set_int(lt::settings_pack::proxy_port, number(proxy, "port", 1080));
    pack.set_str(lt::settings_pack::proxy_username, text(proxy, "username")); pack.set_str(lt::settings_pack::proxy_password, text(proxy, "password"));
    pack.set_bool(lt::settings_pack::proxy_hostnames, true); pack.set_bool(lt::settings_pack::proxy_peer_connections, true); pack.set_bool(lt::settings_pack::proxy_tracker_connections, true);
  }
  return pack;
}
static void add_filter_rule(lt::ip_filter& filter, std::string rule) {
  auto const slash = rule.find('/'); auto const dash = rule.find('-');
  lt::address first, last;
  if (slash != std::string::npos) {
    first = lt::make_address(rule.substr(0, slash)); int const bits = std::stoi(rule.substr(slash + 1));
    if (first.is_v4()) {
      if (bits < 0 || bits > 32) throw std::invalid_argument("Invalid IPv4 CIDR prefix");
      std::uint32_t const mask = bits == 0 ? 0 : std::uint32_t(0xffffffffu << (32 - bits));
      auto const value = first.to_v4().to_uint(); first = lt::address_v4(value & mask); last = lt::address_v4(value | ~mask);
    } else {
      if (bits < 0 || bits > 128) throw std::invalid_argument("Invalid IPv6 CIDR prefix");
      auto low = first.to_v6().to_bytes(); auto high = low;
      for (int bit = bits; bit < 128; ++bit) { low[bit / 8] &= std::uint8_t(~(1 << (7 - bit % 8))); high[bit / 8] |= std::uint8_t(1 << (7 - bit % 8)); }
      first = lt::address_v6(low); last = lt::address_v6(high);
    }
  } else if (dash != std::string::npos) { first = lt::make_address(rule.substr(0, dash)); last = lt::make_address(rule.substr(dash + 1)); }
  else first = last = lt::make_address(rule);
  filter.add_rule(first, last, lt::ip_filter::blocked);
}

static std::string metadata_bytes(lt::torrent_info const& ti) {
  lt::add_torrent_params params; params.ti = std::make_shared<lt::torrent_info>(ti);
  auto bytes = lt::write_torrent_file_buf(params, lt::write_flags::allow_missing_piece_layer); return base64(bytes.data(), bytes.size());
}
static void update_priorities(Torrent& torrent, json::object const& request);
static void apply_piece_overrides(Torrent& torrent);
static void set_torrent_options(Torrent& torrent, json::object const& options) {
  auto& h = torrent.handle; if (!h.is_valid()) return;
  if (options.if_contains("downloadLimit")) { torrent.rates->download = number(options, "downloadLimit", -1); h.set_download_limit(std::max(0, number(options, "downloadLimit", -1))); }
  if (options.if_contains("uploadLimit")) { torrent.rates->upload = number(options, "uploadLimit", -1); h.set_upload_limit(std::max(0, number(options, "uploadLimit", -1))); }
  if (options.if_contains("superSeed")) h.set_flags(boolean(options, "superSeed") ? lt::torrent_flags::super_seeding : lt::torrent_flags_t{}, lt::torrent_flags::super_seeding);
  if (options.if_contains("strategy")) h.set_flags(text(options, "strategy") == "sequential" ? lt::torrent_flags::sequential_download : lt::torrent_flags_t{}, lt::torrent_flags::sequential_download);
  bool const uploadOnly = boolean(torrent.options, "readOnly") || torrent.rates->download == 0 || (torrent.globalRates && torrent.globalRates->download == 0);
  h.set_flags(uploadOnly ? lt::torrent_flags::upload_mode : lt::torrent_flags_t{}, lt::torrent_flags::upload_mode);
}
static void install_torrent(Context& ctx, Torrent& torrent) {
  lt::add_torrent_params params;
  if (!text(torrent.options, "resumeData").empty()) { auto bytes = unbase64(text(torrent.options, "resumeData")); params = lt::read_resume_data(bytes); }
  params.ti = std::make_shared<lt::torrent_info>(*torrent.metadata);
  params.url_seeds = torrent.urlSeeds;
  params.http_seeds = torrent.httpSeeds;
  params.save_path = text(torrent.options, "savePath");
  params.flags &= ~(lt::torrent_flags::auto_managed | lt::torrent_flags::paused | lt::torrent_flags::seed_mode | lt::torrent_flags::stop_when_ready);
  params.flags |= lt::torrent_flags::duplicate_is_error | lt::torrent_flags::apply_ip_filter;
  if (boolean(torrent.options, "paused")) params.flags |= lt::torrent_flags::stop_when_ready;
  if (boolean(torrent.options, "readOnly")) {
    params.flags |= lt::torrent_flags::upload_mode;
    std::lock_guard<std::mutex> lock(ctx.registry->mutex);
    ctx.registry->entries.insert(storage_key(params.save_path, params.ti->info_hashes().v1));
  } else {
    std::lock_guard<std::mutex> lock(ctx.registry->mutex);
    ctx.registry->entries.erase(storage_key(params.save_path, params.ti->info_hashes().v1));
  }
  if (auto const* mappings = torrent.options.if_contains("filePaths")) {
    auto const& files = params.ti->layout();
    for (auto const index : files.file_range()) {
      auto const* mapped = mappings->as_object().if_contains(files.file_path(index));
      if (mapped) params.renamed_files[index] = std::string(mapped->as_string());
    }
  }
  if (auto const* trackers = torrent.options.if_contains("trackers")) {
    params.trackers.clear(); for (auto const& tracker : trackers->as_array()) { auto url = std::string(tracker.as_string()); if (allowed_tracker(ctx, url)) params.trackers.push_back(std::move(url)); }

  }
  torrent.globalRates = ctx.rates;
  torrent.rates->download = number(torrent.options, "downloadLimit", -1); torrent.rates->upload = number(torrent.options, "uploadLimit", -1);
  if (!boolean(ctx.options, "pex", true)) params.flags |= lt::torrent_flags::disable_pex;
  params.extensions.emplace_back([local = torrent.rates, global = ctx.rates](lt::torrent_handle const&, lt::client_data_t) { return std::make_shared<RateTorrent>(local, global); });
  torrent.storageKey = storage_key(params.save_path, params.ti->info_hashes().v1);
  if (auto const* priorities = torrent.options.if_contains("priorities")) {
    for (auto const& value : priorities->as_array()) { int const p = value.to_number<int>(); if (p < 0 || p > 7) throw std::invalid_argument("Invalid initial file priority"); params.file_priorities.emplace_back(lt::download_priority_t(p)); }
  }
  params.max_connections = number(ctx.options, "maxConnectionsPerTorrent", 40);
  lt::error_code error;
  torrent.handle = ctx.session->add_torrent(params, error);
  if (error) throw std::runtime_error(error.message());
  torrent.admitted = true; torrent.admitting = false;
  set_torrent_options(torrent, torrent.options);
  apply_piece_overrides(torrent);
  for (auto const& peer : torrent.pendingPeers) torrent.handle.connect_peer(peer);
  torrent.pendingPeers.clear();
}

static Torrent& find_torrent(Context& ctx, json::object const& request) {
  auto const found = ctx.torrents.find(text(request, "id"));
  if (found == ctx.torrents.end()) throw std::invalid_argument("The torrent does not exist");
  return *found->second;
}
static json::object peer_snapshot(lt::peer_info const& peer) {
  bool const incoming = !(peer.flags & lt::peer_info::outgoing_connection);
  bool const utp = bool(peer.flags & lt::peer_info::utp_socket);
  json::object result{{"id", hash_text(peer.pid)}, {"address", peer.remote_endpoint().address().to_string()}, {"port", peer.remote_endpoint().port()}, {"client", peer.client},
    {"downloaded", peer.total_download}, {"uploaded", peer.total_upload}, {"downloadSpeed", peer.down_speed}, {"uploadSpeed", peer.up_speed},
    {"progress", peer.progress}, {"transport", utp ? (incoming ? "utpIncoming" : "utpOutgoing") : (incoming ? "tcpIncoming" : "tcpOutgoing")},
    {"amChoking", bool(peer.flags & lt::peer_info::choked)}, {"amInterested", bool(peer.flags & lt::peer_info::interesting)},
    {"peerChoking", bool(peer.flags & lt::peer_info::remote_choked)}, {"peerInterested", bool(peer.flags & lt::peer_info::remote_interested)},
    {"encrypted", bool(peer.flags & lt::peer_info::rc4_encrypted)}};
  return result;
}
static json::object torrent_snapshot(Torrent& torrent, bool incremental = false) {
  lt::torrent_status status;
  bool const native = torrent.admitted && torrent.handle.is_valid();
  if (native) status = torrent.handle.status(lt::torrent_handle::query_pieces | lt::torrent_handle::query_verified_pieces);
  auto ti = native ? torrent.handle.torrent_file() : torrent.metadata;
  if (ti && torrent.metadataBytes.empty()) torrent.metadataBytes = metadata_bytes(*ti);
  json::array files, peers, trackers;
  std::string pieceBits;
  std::vector<std::int64_t> progress; std::vector<lt::download_priority_t> priorities;
  if (native && ti) { torrent.handle.file_progress(progress); priorities = torrent.handle.get_file_priorities(); }
  if (ti) {
    auto const& layout = ti->layout();
    lt::renamed_files renames; if (native) renames = torrent.handle.get_renamed_files();
    if (!incremental || !torrent.filesSent) for (auto const index : layout.file_range()) {
      std::string const original = layout.file_path(index); std::string path = original;
      if (native) path = renames.file_path(layout, index);
      else if (auto const* mappings = torrent.options.if_contains("filePaths")) if (auto const* mapped = mappings->as_object().if_contains(original)) path = std::string(mapped->as_string());
      int const i = int(index);
      files.push_back(json::object{{"index", i}, {"name", fs::path(path).filename().string()}, {"path", path}, {"torrentPath", original}, {"offset", layout.file_offset(index)},
        {"length", layout.file_size(index)}, {"downloaded", i < int(progress.size()) ? progress[i] : 0}, {"priority", i < int(priorities.size()) ? int(static_cast<std::uint8_t>(priorities[i])) : 4}});
    }
    pieceBits.assign(std::size_t((ti->num_pieces() + 7) / 8), '\0');
    for (int i = 0; i < ti->num_pieces(); ++i) if (native && i < status.pieces.size() && status.pieces[lt::piece_index_t(i)]) pieceBits[std::size_t(i / 8)] |= char(0x80 >> (i % 8));
  }
  if (native) {
    std::vector<lt::peer_info> infos; torrent.handle.get_peer_info(infos); for (auto const& peer : infos) {
      auto snapshot = peer_snapshot(peer); auto const endpoint = peer.remote_endpoint();
      if (torrent.rtcPeers.count(endpoint.address().to_string() + ":" + std::to_string(endpoint.port()))) snapshot["transport"] = "webrtc";
      peers.push_back(std::move(snapshot));
    }
    for (auto const& tracker : torrent.handle.trackers()) trackers.push_back(json::object{{"url", tracker.url}, {"tier", tracker.tier}, {"message", nullptr}, {"verified", tracker.verified}});
  }
  bool const emitFiles = ti && (!incremental || !torrent.filesSent);
  bool const emitBits = !incremental || torrent.previousPieceBits != pieceBits;
  bool const emitMetadata = !torrent.metadataBytes.empty() && (!incremental || !torrent.metadataSent);
  if (incremental) { torrent.previousPieceBits = pieceBits; torrent.metadataSent = !torrent.metadataBytes.empty(); torrent.filesSent = bool(ti); }
  return json::object{{"id", torrent.id}, {"name", ti ? ti->name() : text(torrent.options, "name", torrent.id)}, {"savePath", text(torrent.options, "savePath")},
    {"comment", text(torrent.options, "comment")}, {"createdBy", text(torrent.options, "createdBy")}, {"hasMetadata", bool(ti)}, {"admitted", torrent.admitted}, {"state", native ? int(status.state) : 2}, {"paused", native ? bool(status.flags & lt::torrent_flags::paused) : boolean(torrent.options, "paused")},
    {"done", native && status.is_finished}, {"progress", native ? status.progress : 0}, {"downloaded", native ? status.total_done : 0}, {"received", native ? status.total_payload_download : 0},
    {"uploaded", native ? status.total_payload_upload : 0}, {"downloadSpeed", native ? status.download_payload_rate : 0}, {"uploadSpeed", native ? status.upload_payload_rate : 0},
    {"length", ti ? ti->total_size() : 0}, {"pieceLength", ti ? ti->piece_length() : 0}, {"pieceCount", ti ? ti->num_pieces() : 0}, {"pieceBits", emitBits ? json::value(base64(pieceBits.data(), pieceBits.size())) : json::value(nullptr)}, {"verifiedPieces", native ? status.num_pieces : 0},
    {"numPeers", native ? status.num_peers : 0}, {"numSeeds", native ? status.num_seeds : 0}, {"error", native && status.errc ? json::value(status.errc.message()) : json::value(nullptr)},
    {"private", ti && ti->priv()}, {"magnet", text(torrent.options, "magnet", text(torrent.options, "source"))},
    {"metadata", emitMetadata ? json::value(torrent.metadataBytes) : json::value(nullptr)}, {"files", emitFiles ? json::value(std::move(files)) : json::value(nullptr)}, {"peers", std::move(peers)}, {"trackers", std::move(trackers)}};
}
static json::object session_snapshot(Context& ctx) {
  json::array torrents; std::int64_t received = 0, uploaded = 0; int down = 0, up = 0;
  for (auto const& item : ctx.torrents) {
    if (item.second->removing || item.second->admitting) continue;
    auto state = torrent_snapshot(*item.second, true); received += state.at("received").as_int64(); uploaded += state.at("uploaded").as_int64();
    down += state.at("downloadSpeed").to_number<int>(); up += state.at("uploadSpeed").to_number<int>(); torrents.push_back(std::move(state));
  }
  ctx.session->post_dht_stats();
  if (ctx.dhtSession) ctx.dhtSession->post_dht_stats();
  int port = ctx.session->listen_port();
  auto const* proxy = ctx.options.if_contains("proxy");
  bool const socks = proxy && proxy->is_object() && text(proxy->as_object(), "type", "none") == "socks5";
  if (socks && boolean(ctx.options, "utp") && number(ctx.options, "announcePort") > 0) port = number(ctx.options, "announcePort");
  return {{"version", LIBTORRENT_VERSION}, {"localPort", number(ctx.options, "listenPort")}, {"port", port}, {"listening", ctx.session->is_listening() && (!ctx.dhtSession || ctx.dhtSession->is_listening())}, {"dhtNodes", ctx.dhtNodes},
    {"downloadSpeed", down}, {"uploadSpeed", up}, {"received", received}, {"uploaded", uploaded}, {"torrents", std::move(torrents)}};
}

static void apply_piece_overrides(Torrent& torrent) {
  if (!torrent.admitted || !torrent.handle.is_valid() || !torrent.metadata) return;
  auto const& files = torrent.metadata->layout();
  std::vector<lt::download_priority_t> filePriorities;
  if (auto const* values = torrent.options.if_contains("priorities")) for (auto const& value : values->as_array()) filePriorities.emplace_back(lt::download_priority_t(value.to_number<int>()));
  std::vector<lt::download_priority_t> pieces(std::size_t(torrent.metadata->num_pieces()), lt::dont_download);
  for (auto const index : files.file_range()) {
    if (files.file_size(index) == 0 || files.pad_file_at(index)) continue;
    int const i = int(index);
    auto const priority = i < int(filePriorities.size()) ? filePriorities[std::size_t(i)] : lt::default_priority;
    int const from = int(files.file_offset(index) / torrent.metadata->piece_length());
    int const to = int((files.file_offset(index) + files.file_size(index) - 1) / torrent.metadata->piece_length());
    for (int piece = from; piece <= to; ++piece) pieces[std::size_t(piece)] = std::max(pieces[std::size_t(piece)], priority);
    if (boolean(torrent.options, "firstLast") && priority != lt::dont_download) { pieces[std::size_t(from)] = lt::top_priority; pieces[std::size_t(to)] = lt::top_priority; }
  }
  for (auto const& item : torrent.ranges) for (int piece = item.second.first; piece <= item.second.second; ++piece) {
    pieces[std::size_t(piece)] = lt::top_priority;
    torrent.handle.set_piece_deadline(lt::piece_index_t(piece), (piece - item.second.first) * 50);
  }
  torrent.handle.prioritize_pieces(pieces);
}
static void update_priorities(Torrent& torrent, json::object const& request) {
  if (request.if_contains("firstLast")) torrent.options["firstLast"] = boolean(request, "firstLast");
  if (auto const* values = request.if_contains("priorities")) {
    std::vector<lt::download_priority_t> priorities;
    for (auto const& value : values->as_array()) { int const p = value.to_number<int>(); if (p < 0 || p > 7) throw std::invalid_argument("Invalid file priority"); priorities.emplace_back(lt::download_priority_t(p)); }
    torrent.options["priorities"] = *values;
    if (torrent.admitted && torrent.handle.is_valid()) torrent.handle.prioritize_files(priorities);
  }
  apply_piece_overrides(torrent);
}

static json::value dispatch(Context& ctx, json::object const& request) {
  std::string const op = text(request, "op");
  if (op == "snapshot") return session_snapshot(ctx);
  if (op == "diagnostics") {
    ctx.session->post_session_stats();
    int incoming = 0, outgoing = 0, pending = 0;
    for (auto const& item : ctx.torrents) if (item.second->admitted && item.second->handle.is_valid()) {
      std::vector<lt::peer_info> peers; item.second->handle.get_peer_info(peers);
      for (auto const& peer : peers) {
        if (peer.flags & lt::peer_info::connecting) ++pending;
        else if (peer.flags & lt::peer_info::outgoing_connection) ++outgoing;
        else ++incoming;
      }
    }
    json::object metrics;
    for (auto const& item : ctx.metricIndices) if (item.second < int(ctx.counters.size())) metrics[item.first] = ctx.counters[item.second];
    return json::object{{"engine", "libtorrent"}, {"connectedIncoming", incoming}, {"connectedOutgoing", outgoing}, {"connectedTotal", incoming + outgoing}, {"pendingOutgoing", pending}, {"metrics", std::move(metrics)}, {"recentErrors", ctx.peerErrors}};
  }
  if (op == "add") {
    auto torrent = std::make_unique<Torrent>(); torrent->id = text(request, "id"); torrent->options = request;
    if (torrent->id.empty() || ctx.torrents.count(torrent->id)) throw std::invalid_argument("Invalid or duplicate torrent id");
    auto const source = text(request, "source");
    if (source.rfind("magnet:", 0) == 0) {
      lt::error_code error; auto params = lt::parse_magnet_uri(source, error); if (error) throw std::invalid_argument(error.message());
      torrent->urlSeeds = params.url_seeds;
      torrent->httpSeeds = params.http_seeds;
      auto const unique = std::to_string(std::chrono::steady_clock::now().time_since_epoch().count());
      torrent->quarantine = (fs::temp_directory_path() / ("tofu-metadata-" + torrent->id + "-" + unique)).string();
      fs::create_directories(torrent->quarantine);
      if (auto const* trackers = request.if_contains("trackers")) { params.trackers.clear(); for (auto const& tracker : trackers->as_array()) params.trackers.emplace_back(tracker.as_string()); }
      params.trackers.erase(std::remove_if(params.trackers.begin(), params.trackers.end(), [&ctx](std::string const& url) { return !allowed_tracker(ctx, url); }), params.trackers.end());
      params.save_path = torrent->quarantine;
      torrent->storageKey = storage_key(params.save_path, params.info_hashes.v1);
      params.flags &= ~(lt::torrent_flags::auto_managed | lt::torrent_flags::paused);
      params.flags |= lt::torrent_flags::upload_mode;
      if (!boolean(ctx.options, "pex", true)) params.flags |= lt::torrent_flags::disable_pex;
      params.max_connections = number(ctx.options, "maxConnectionsPerTorrent", 40);
      torrent->handle = ctx.session->add_torrent(params, error);
      if (error) { std::error_code ignored; fs::remove_all(torrent->quarantine, ignored); throw std::runtime_error(error.message()); }
    } else {
      auto const bytes = unbase64(source);
      auto parsed = lt::load_torrent_buffer(lt::span<char const>(bytes.data(), bytes.size()));
      torrent->urlSeeds = parsed.url_seeds;
      torrent->httpSeeds = parsed.http_seeds;
      torrent->metadata = parsed.ti;
      torrent->options["comment"] = parsed.comment; torrent->options["createdBy"] = parsed.created_by;
      torrent->options["magnet"] = lt::make_magnet_uri(parsed);
      torrent->metadataBytes = source;
      ctx.events.push_back(json::object{{"type", "metadata"}, {"id", torrent->id}});
    }
    auto const id = torrent->id;
    ctx.torrents.emplace(id, std::move(torrent));
    return torrent_snapshot(*ctx.torrents.at(id));
  }
  if (op == "configure" && text(request, "id").empty()) {
    lt::settings_pack pack;
    if (request.if_contains("announcePort")) { int const port = number(request, "announcePort"); if (port < 1 || port > 65535) throw std::invalid_argument("Invalid announce port"); ctx.options["announcePort"] = port; pack.set_int(lt::settings_pack::announce_port, port); }
    if (request.if_contains("downloadLimit")) { ctx.rates->download = number(request, "downloadLimit", -1); pack.set_int(lt::settings_pack::download_rate_limit, std::max(0, number(request, "downloadLimit", -1))); }
    if (request.if_contains("uploadLimit")) { ctx.rates->upload = number(request, "uploadLimit", -1); pack.set_int(lt::settings_pack::upload_rate_limit, std::max(0, number(request, "uploadLimit", -1))); }
    if (request.if_contains("seedingOutgoingConnections")) pack.set_bool(lt::settings_pack::seeding_outgoing_connections, boolean(request, "seedingOutgoingConnections"));
    if (request.if_contains("maxConnections")) pack.set_int(lt::settings_pack::connections_limit, number(request, "maxConnections", 80));
    if (auto const* policy = request.if_contains("connectionPolicy")) {
      auto const& p = policy->as_object();
      if (p.if_contains("attemptsPerSecond")) pack.set_int(lt::settings_pack::connection_speed, std::max(1, number(p, "attemptsPerSecond", 3)));
      if (p.if_contains("maxConnections")) pack.set_int(lt::settings_pack::connections_limit, number(p, "maxConnections", 80));
      if (p.if_contains("retryDelaysMs")) { auto const& delays = p.at("retryDelaysMs").as_array(); if (!delays.empty()) pack.set_int(lt::settings_pack::min_reconnect_time, std::max(1, delays.front().to_number<int>() / 1000)); }
    }
    ctx.session->apply_settings(pack);
    for (auto const& item : ctx.torrents) set_torrent_options(*item.second, json::object{});
    return json::object{{"ok", true}};
  }
  if (op == "banPeer") {
    auto filter = ctx.session->get_ip_filter(); add_filter_rule(filter, text(request, "address")); ctx.session->set_ip_filter(filter); return json::object{{"ok", true}};
  }
  auto& torrent = find_torrent(ctx, request); auto& h = torrent.handle;
  if (op == "admit") {
    if (!torrent.metadata) throw std::runtime_error("Torrent metadata is not available");
    if (torrent.admitted || torrent.admitting) return json::object{{"ok", true}};
    if (h.is_valid()) { torrent.admitting = true; h.pause(); ctx.session->remove_torrent(h); }
    else install_torrent(ctx, torrent);
    return json::object{{"ok", true}};
  }
  if (op == "remove") {
    torrent.removing = true; torrent.admitting = false;
    if (h.is_valid()) { h.pause(); ctx.session->remove_torrent(h); }
    else { ctx.events.push_back(json::object{{"type", "removed"}, {"id", torrent.id}}); ctx.torrents.erase(torrent.id); }
    return json::object{{"ok", true}};
  }
  if (op == "snapshotTorrent") return torrent_snapshot(torrent);
  if (op == "configure") {
    for (auto const& item : request) if (item.key() != "id" && item.key() != "op") torrent.options[item.key()] = item.value();
    set_torrent_options(torrent, request);
    if (request.if_contains("priorities") || request.if_contains("firstLast")) update_priorities(torrent, request);
    return json::object{{"ok", true}};
  }
  if (op == "pause") { torrent.options["paused"] = true; if (h.is_valid()) h.pause(); return json::object{{"ok", true}}; }
  if (op == "resume") { torrent.options["paused"] = false; if (h.is_valid()) { h.unset_flags(lt::torrent_flags::stop_when_ready); h.resume(); } return json::object{{"ok", true}}; }
  if (op == "connectPeer") {
    lt::error_code error; auto const host = lt::make_address(text(request, "host"), error); if (error) throw std::invalid_argument("Peers must have numeric IP addresses");
    int const port = number(request, "port"); if (port <= 0 || port > 65'535) throw std::invalid_argument("Invalid peer port");
    auto endpoint = lt::tcp::endpoint(host, std::uint16_t(port));
    if (h.is_valid()) h.connect_peer(endpoint); else torrent.pendingPeers.push_back(endpoint);
    return json::object{{"ok", true}};
  }
  if (op == "reannounce") { if (!h.is_valid()) return json::object{{"ok", false}}; h.force_reannounce(0, lt::torrent_handle::ignore_min_interval | lt::torrent_handle::high_priority); h.force_dht_announce(); torrent.nextDhtLookup = {}; return json::object{{"ok", true}}; }
  if (op == "replaceTrackers") {
    torrent.options["trackers"] = request.at("trackers");
    if (!h.is_valid()) return json::object{{"ok", true}};
    std::vector<lt::announce_entry> trackers; int tier = 0;
    for (auto const& value : request.at("trackers").as_array()) { auto const url = std::string(value.as_string()); if (!allowed_tracker(ctx, url)) continue; lt::announce_entry entry(url); entry.tier = tier++; trackers.push_back(std::move(entry)); }
    h.replace_trackers(trackers); h.force_reannounce(); return json::object{{"ok", true}};
  }
  if (!h.is_valid() || !torrent.admitted) throw std::runtime_error("The torrent is not admitted");
  if (op == "priorities") { update_priorities(torrent, request); return json::object{{"ok", true}}; }
  if (op == "streamRange") {
    auto const name = text(request, "request");
    if (boolean(request, "release")) torrent.ranges.erase(name);
    else {
      int const from = number(request, "from"); int const to = number(request, "to");
      if (from < 0 || to < from || !torrent.metadata || to >= torrent.metadata->num_pieces()) throw std::invalid_argument("Invalid streaming piece range");
      torrent.ranges[name] = {from, to};
    }
    h.clear_piece_deadlines();
    apply_piece_overrides(torrent);
    return json::object{{"ok", true}};
  }
  if (op == "recheck") { h.force_recheck(); return json::object{{"ok", true}}; }
  if (op == "flush") {
    auto records = ctx.registry;
    FlushResult result{torrent.id, text(request, "request"), {}};
    std::lock_guard<std::mutex> lock(records->mutex);
    if (!records->io || !records->disk) throw std::runtime_error("The torrent storage is closed");
    boost::asio::post(*records->io, [records, key = torrent.storageKey, result = std::move(result)]() mutable {
      std::lock_guard<std::mutex> lock(records->mutex);
      if (records->disk) records->disk->flush(key, std::move(result));
      else { result.error = "The torrent storage is closed"; records->flushed.push_back(std::move(result)); }
    });
    return json::object{{"ok", true}};
  }
  if (op == "readPiece") { h.read_piece(lt::piece_index_t(number(request, "piece"))); return json::object{{"ok", true}}; }
  if (op == "saveResume") { h.save_resume_data(lt::torrent_handle::save_info_dict); return json::object{{"ok", true}}; }
  if (op == "rename") {
    if (boolean(torrent.options, "readOnly")) throw std::runtime_error("Shared source files cannot be renamed by the torrent engine");
    h.rename_file(lt::file_index_t(number(request, "index")), text(request, "path")); return json::object{{"ok", true}};
  }
  throw std::invalid_argument("Unknown libtorrent command: " + op);
}

static Torrent* event_torrent(Context& ctx, lt::torrent_handle const& h) {
  for (auto const& item : ctx.torrents) if (item.second->handle == h) return item.second.get();
  return nullptr;
}
static void drive_dht(Context& ctx) {
  if (!ctx.dhtSession) return;
  auto const now = std::chrono::steady_clock::now();
  auto const* proxy = ctx.options.if_contains("proxy");
  bool const restricted = proxy && proxy->is_object() && text(proxy->as_object(), "type", "none") != "none";
  for (auto const& item : ctx.torrents) {
    auto& torrent = *item.second;
    if (torrent.removing || torrent.admitting || !torrent.handle.is_valid() || boolean(torrent.options, "paused") || (torrent.metadata && torrent.metadata->priv()) || torrent.nextDhtLookup > now) continue;
    auto const hash = torrent.handle.info_hashes().get_best();
    ctx.dhtSession->dht_get_peers(hash);
    if (torrent.admitted && !restricted) ctx.dhtSession->dht_announce(hash, ctx.session->listen_port());
    torrent.nextDhtLookup = now + std::chrono::minutes(15);
  }
}
static json::array collect(Context& ctx) {
  {
    std::lock_guard<std::mutex> lock(ctx.registry->mutex);
    for (auto const& result : ctx.registry->flushed) {
      json::object event{{"type", "flushed"}, {"id", result.id}, {"request", result.request}};
      if (!result.error.empty()) event["message"] = result.error;
      ctx.events.push_back(std::move(event));
    }
    ctx.registry->flushed.clear();
  }
  drive_dht(ctx);
  std::vector<lt::alert*> alerts; ctx.session->pop_alerts(&alerts);
  if (ctx.dhtSession) {
    std::vector<lt::alert*> auxiliary; ctx.dhtSession->pop_alerts(&auxiliary);
    alerts.insert(alerts.end(), auxiliary.begin(), auxiliary.end());
  }
  for (auto const* alert : alerts) {
    if (auto const* failed = lt::alert_cast<lt::peer_error_alert>(alert)) {
      ctx.peerErrors.push_back(json::object{{"message", failed->message()}}); if (ctx.peerErrors.size() > 64) ctx.peerErrors.erase(ctx.peerErrors.begin()); continue;
    }
    if (auto const* failed = lt::alert_cast<lt::peer_disconnected_alert>(alert)) {
      if (auto* torrent = event_torrent(ctx, failed->handle)) if (auto const* endpoint = std::get_if<lt::peer_alert::ip_endpoint>(&failed->ep)) torrent->rtcPeers.erase(endpoint->address().to_string() + ":" + std::to_string(endpoint->port()));
      ctx.peerErrors.push_back(json::object{{"message", failed->message()}}); if (ctx.peerErrors.size() > 64) ctx.peerErrors.erase(ctx.peerErrors.begin()); continue;
    }
    if (auto const* peers = lt::alert_cast<lt::dht_get_peers_reply_alert>(alert)) {
      for (auto const& item : ctx.torrents) {
        auto& torrent = *item.second;
        if (torrent.removing || torrent.admitting || !torrent.handle.is_valid() || torrent.handle.info_hashes().get_best() != peers->info_hash) continue;
        for (auto const& peer : peers->peers()) torrent.handle.connect_peer(peer, lt::peer_info::dht);
      }
      continue;
    }
    if (auto const* stats = lt::alert_cast<lt::session_stats_alert>(alert)) { auto values = stats->counters(); ctx.counters.assign(values.begin(), values.end()); continue; }
    if (auto const* stats = lt::alert_cast<lt::dht_stats_alert>(alert)) { int count = 0; for (auto const& bucket : stats->routing_table) count += bucket.num_nodes; auto const endpoint = stats->local_endpoint; ctx.dhtTables[endpoint.address().to_string() + ":" + std::to_string(endpoint.port())] = count; ctx.dhtNodes = 0; for (auto const& item : ctx.dhtTables) ctx.dhtNodes += item.second; continue; }
    if (auto const* failed = lt::alert_cast<lt::socks5_alert>(alert)) {
      bool const required = boolean(ctx.options, "dht", true) || boolean(ctx.options, "utp");
      ctx.events.push_back(json::object{{"type", required ? "networkError" : "warning"}, {"message", failed->message()}}); continue;
    }
    // A failed route enumeration (macOS sysctl ENOMEM while routes change) is informational:
    // libtorrent still opens every listen socket.
    if (auto const* failed = lt::alert_cast<lt::listen_failed_alert>(alert)) { if (failed->op == lt::operation_t::enum_route || (text(ctx.options, "bindAddress").empty() && ctx.session->is_listening())) continue; ctx.events.push_back(json::object{{"type", "networkError"}, {"message", failed->message()}}); continue; }
    if (lt::alert_cast<lt::listen_succeeded_alert>(alert)) { ctx.events.push_back(json::object{{"type", "listening"}}); continue; }
    auto const* torrentAlert = dynamic_cast<lt::torrent_alert const*>(alert); if (!torrentAlert) continue;
    auto* torrent = event_torrent(ctx, torrentAlert->handle); if (!torrent) continue;
    json::object event{{"id", torrent->id}};
    if (auto const* removed = lt::alert_cast<lt::torrent_removed_alert>(alert)) {
      (void)removed;
      torrent->removed = true;
      continue;
    }
    // Alerts queued before removal can outlive the session's torrent handle.
    if (torrent->removing || torrent->admitting || torrent->removed || !torrent->handle.is_valid()) continue;
    if (auto const* connected = lt::alert_cast<lt::peer_connect_alert>(alert)) {
      if (connected->socket_type == lt::socket_type_t::rtc) if (auto const* endpoint = std::get_if<lt::peer_alert::ip_endpoint>(&connected->ep)) torrent->rtcPeers.insert(endpoint->address().to_string() + ":" + std::to_string(endpoint->port()));
      continue;
    } else if (lt::alert_cast<lt::file_prio_alert>(alert)) {
      torrent->filesSent = false;
      apply_piece_overrides(*torrent); continue;
    } else if (lt::alert_cast<lt::metadata_received_alert>(alert)) {
      torrent->metadata = torrent->handle.torrent_file(); if (torrent->metadata) torrent->metadataBytes = metadata_bytes(*torrent->metadata);
      event["type"] = "metadata";
    } else if (auto const* piece = lt::alert_cast<lt::read_piece_alert>(alert)) {
      event["type"] = "piece"; event["piece"] = int(piece->piece);
      if (piece->error) event["message"] = piece->error.message(); else event["data"] = base64(piece->buffer.get(), piece->size);
    } else if (auto const* resume = lt::alert_cast<lt::save_resume_data_alert>(alert)) {
      event["type"] = "resume"; auto bytes = lt::write_resume_data_buf(resume->params); event["data"] = base64(bytes.data(), bytes.size());
    } else if (auto const* failed = lt::alert_cast<lt::save_resume_data_failed_alert>(alert)) { event["type"] = "resumeError"; event["message"] = failed->error.message(); }
    else if (lt::alert_cast<lt::torrent_checked_alert>(alert)) { event["type"] = "checked"; }
    else if (lt::alert_cast<lt::torrent_finished_alert>(alert)) { event["type"] = "done"; }
    else if (auto const* renamed = lt::alert_cast<lt::file_renamed_alert>(alert)) { torrent->filesSent = false; event["type"] = "renamed"; event["index"] = int(renamed->index); }
    else if (auto const* failed = lt::alert_cast<lt::file_rename_failed_alert>(alert)) { event["type"] = "renameError"; event["index"] = int(failed->index); event["message"] = failed->error.message(); }
    else if (auto const* tracker = lt::alert_cast<lt::tracker_reply_alert>(alert)) {
      event["type"] = "trackerReply"; event["url"] = tracker->tracker_url();
      auto const status = torrent->handle.status(); event["complete"] = status.num_complete; event["incomplete"] = status.num_incomplete;
    } else if (auto const* tracker = lt::alert_cast<lt::tracker_announce_alert>(alert)) { event["type"] = "trackerAnnounce"; event["url"] = tracker->tracker_url(); }
    else if (auto const* tracker = lt::alert_cast<lt::tracker_error_alert>(alert)) { event["type"] = "trackerError"; event["url"] = tracker->tracker_url(); event["message"] = tracker->message(); }
    else if (auto const* failed = lt::alert_cast<lt::file_error_alert>(alert)) { event["type"] = "error"; event["message"] = failed->error.message(); }
    else if (auto const* failed = lt::alert_cast<lt::torrent_error_alert>(alert)) { event["type"] = "error"; event["message"] = failed->error.message(); }
    else if (auto const* failed = lt::alert_cast<lt::hash_failed_alert>(alert)) { event["type"] = "hashFailed"; event["piece"] = int(failed->piece_index); }
    else continue;
    ctx.events.push_back(std::move(event));
  }
  for (auto item = ctx.torrents.begin(); item != ctx.torrents.end();) {
    auto& torrent = *item->second;
    bool active;
    { std::lock_guard<std::mutex> lock(ctx.registry->mutex); active = ctx.registry->active.count(torrent.storageKey) != 0; }
    if (!torrent.removed || active) { ++item; continue; }
    torrent.handle = {};
    if (!torrent.quarantine.empty()) { std::error_code ignored; fs::remove_all(torrent.quarantine, ignored); torrent.quarantine.clear(); }
    if (torrent.admitting && !torrent.removing) {
      torrent.removed = false; install_torrent(ctx, torrent);
      ctx.events.push_back(json::object{{"type", "admitted"}, {"id", torrent.id}}); ++item;
    } else {
      ctx.events.push_back(json::object{{"type", "removed"}, {"id", torrent.id}}); item = ctx.torrents.erase(item);
    }
  }
  json::array result; result.swap(ctx.events); return result;
}

static napi_value open(napi_env env, napi_callback_info info) {
  try {
    napi_value args[1]; std::size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count != 1) throw std::invalid_argument("open requires network options JSON");
    auto options = json::parse(read_napi_string(env, args[0])).as_object();
    if (number(options, "listenPort") == 0) options["listenPort"] = select_listen_port(text(options, "bindAddress"));
    auto ctx = std::make_shared<Context>(); ctx->options = options;
    for (auto const& metric : lt::session_stats_metrics()) ctx->metricIndices.emplace(metric.name, metric.value_index);
    int const dhtPort = number(options, "dhtPort");
    bool const auxiliaryDht = boolean(options, "dht", true) && dhtPort > 0 && dhtPort != number(options, "listenPort");
    auto mainOptions = options; if (auxiliaryDht) mainOptions["dht"] = false;
    lt::session_params params(settings(mainOptions));
    if (auto const* blocked = options.if_contains("blocked")) for (auto const& rule : blocked->as_array()) add_filter_rule(params.ip_filter, std::string(rule.as_string()));
    params.disk_io_constructor = [registry = ctx->registry](lt::io_context& io, lt::settings_interface const& settings, lt::counters& counters) { return std::make_unique<GuardedDisk>(io, settings, counters, registry); };
    ctx->session = std::make_unique<lt::session>(std::move(params));
    // Rate and connection limits apply to loopback/LAN and every transport as well.
    lt::ip_filter classes;
    classes.add_rule(lt::make_address("0.0.0.0"), lt::make_address("255.255.255.255"), 1);
    classes.add_rule(lt::make_address("::"), lt::make_address("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"), 1);
    ctx->session->set_peer_class_filter(classes);
    ctx->session->set_peer_class_type_filter(lt::peer_class_type_filter{});
    if (auxiliaryDht) {
      auto auxiliary = options;
      auxiliary["listenPort"] = dhtPort; auxiliary["dht"] = true; auxiliary["utp"] = false;
      auxiliary["lsd"] = false; auxiliary["natPmp"] = false; auxiliary["natUpnp"] = false;
      auxiliary["enableIncomingTcp"] = false; auxiliary["enableOutgoingTcp"] = false;
      lt::session_params dhtParams(settings(auxiliary));
      if (auto const* blocked = options.if_contains("blocked")) for (auto const& rule : blocked->as_array()) add_filter_rule(dhtParams.ip_filter, std::string(rule.as_string()));
      ctx->dhtSession = std::make_unique<lt::session>(std::move(dhtParams));
    }
    auto owner = std::make_unique<Holder>(); owner->context = std::move(ctx);
    napi_value result;
    if (napi_create_external(env, owner.get(), finalize, nullptr, &result) != napi_ok) throw std::runtime_error("Unable to create native session handle");
    napi_add_env_cleanup_hook(env, cleanup, owner.get()); owner.release(); return result;
  } catch (std::exception const& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
static napi_value command(napi_env env, napi_callback_info info) {
  try {
    napi_value args[2]; std::size_t count = 2; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count != 2) throw std::invalid_argument("command requires session and JSON request");
    auto& ctx = context(env, args[0]); auto request = json::parse(read_napi_string(env, args[1])).as_object();
    return string_value(env, json::serialize(dispatch(ctx, request)));
  } catch (std::exception const& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
static napi_value poll(napi_env env, napi_callback_info info) {
  try {
    napi_value args[1]; std::size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count != 1) throw std::invalid_argument("poll requires a session");
    return string_value(env, json::serialize(collect(context(env, args[0]))));
  } catch (std::exception const& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
struct CloseWork { std::shared_ptr<Context> context; napi_deferred deferred; napi_async_work work; };
static napi_value close(napi_env env, napi_callback_info info) {
  try {
    napi_value args[1]; std::size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count != 1) throw std::invalid_argument("close requires a session");
    auto* owner = holder(env, args[0]);
    auto work = std::make_unique<CloseWork>(); work->context = owner->context;
    napi_value result; napi_create_promise(env, &work->deferred, &result);
    if (!work->context || work->context->closing.exchange(true)) { napi_resolve_deferred(env, work->deferred, undefined(env)); return result; }
    napi_value name = string_value(env, "TofuLibtorrentClose");
    napi_create_async_work(env, nullptr, name,
      [](napi_env, void* p) { static_cast<CloseWork*>(p)->context->shutdown(); },
      [](napi_env env, napi_status status, void* p) { std::unique_ptr<CloseWork> work(static_cast<CloseWork*>(p)); if (status == napi_ok) napi_resolve_deferred(env, work->deferred, undefined(env)); else { napi_value error; napi_create_error(env, nullptr, string_value(env, "Native session shutdown was cancelled"), &error); napi_reject_deferred(env, work->deferred, error); } napi_delete_async_work(env, work->work); }, work.get(), &work->work);
    napi_queue_async_work(env, work->work); work.release(); return result;
  } catch (std::exception const& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
struct CreateWork { json::object options; std::vector<char> bytes; std::string error; napi_deferred deferred; napi_async_work work; };
static napi_value create_torrent(napi_env env, napi_callback_info info) {
  try {
    napi_value args[1]; std::size_t count = 1; napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    if (count != 1) throw std::invalid_argument("createTorrent requires options JSON");
    auto work = std::make_unique<CreateWork>(); work->options = json::parse(read_napi_string(env, args[0])).as_object();
    napi_value result; napi_create_promise(env, &work->deferred, &result);
    napi_value name = string_value(env, "TofuCreateTorrent");
    napi_create_async_work(env, nullptr, name,
      [](napi_env, void* pointer) {
        auto& work = *static_cast<CreateWork*>(pointer);
        try {
          auto const path = fs::path(text(work.options, "path"));
          if (!path.is_absolute()) throw std::invalid_argument("Torrent source must be an absolute path");
          auto files = lt::list_files(path.string());
          if (files.empty()) throw std::invalid_argument("Torrent source contains no files");
          auto flags = lt::create_torrent::v1_only;
          auto const version = text(work.options, "version", "v1");
          if (version == "v2") flags = lt::create_torrent::v2_only;
          else if (version == "hybrid") flags = {};
          lt::create_torrent torrent(std::move(files), number(work.options, "pieceLength"), flags);
          torrent.set_comment(text(work.options, "comment").c_str()); torrent.set_creator(text(work.options, "createdBy", "Tofu").c_str()); torrent.set_priv(boolean(work.options, "private"));
          if (auto const* trackers = work.options.if_contains("trackers")) { int tier = 0; for (auto const& tracker : trackers->as_array()) torrent.add_tracker(std::string(tracker.as_string()), tier++); }
          lt::set_piece_hashes(torrent, path.parent_path().string()); work.bytes = torrent.generate_buf();
        } catch (std::exception const& error) { work.error = error.what(); }
      },
      [](napi_env env, napi_status status, void* pointer) {
        std::unique_ptr<CreateWork> work(static_cast<CreateWork*>(pointer));
        if (status != napi_ok || !work->error.empty()) { napi_value error; napi_create_error(env, nullptr, string_value(env, work->error.empty() ? "Torrent creation was cancelled" : work->error), &error); napi_reject_deferred(env, work->deferred, error); }
        else { napi_value result; napi_create_buffer_copy(env, work->bytes.size(), work->bytes.data(), nullptr, &result); napi_resolve_deferred(env, work->deferred, result); }
        napi_delete_async_work(env, work->work);
      }, work.get(), &work->work);
    napi_queue_async_work(env, work->work); work.release(); return result;
  } catch (std::exception const& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}
static napi_value initialize(napi_env env, napi_value exports) {
  struct Entry { char const* name; napi_callback callback; };
  for (auto const& entry : {Entry{"open", open}, Entry{"command", command}, Entry{"poll", poll}, Entry{"close", close}, Entry{"createTorrent", create_torrent}}) {
    napi_value function; napi_create_function(env, entry.name, NAPI_AUTO_LENGTH, entry.callback, nullptr, &function); napi_set_named_property(env, exports, entry.name, function);
  }
  napi_set_named_property(env, exports, "version", string_value(env, LIBTORRENT_VERSION));
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
