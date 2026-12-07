//! sigp/discv5 nodes for interoperability tests against discv5_interop_node.
//!
//! discv5_sigp_node run [--cl] [--lighthouse] <name>,<secret-key>,<ip4>:<port>[,<ip6>:<port>]...
//!   Starts one node per spec with default sigp configuration, bound to exactly the given
//!   addresses. Prints `enr <name> <node-id> <enr>` per node, then `ready ...`. `--cl` adds the
//!   fields a consensus-layer node advertises. `--lighthouse` applies Lighthouse's discovery
//!   settings, except its table filter, which refuses loopback addresses, and it keeps
//!   reporting discovered peers. Commands arrive on stdin, one per line:
//!     <tag> <name> add <enr>
//!     <tag> <name> ping <enr>
//!     <tag> <name> findnode <enr> <distance>[,<distance>...]
//!     <tag> <name> lookup <target-node-id>
//!     <tag> <name> talk <enr> <protocol> <request-hex>
//!     <tag> <name> set <key> <value-hex>
//!     <tag> <name> enr
//!     <tag> <name> table
//!   Each answers with one stdout line, `<tag> ok ...` or `<tag> err ...`. Discovery events are
//!   printed as `event <name> ...`. Library logs go to stderr under RUST_LOG. `findnode` is
//!   sigp's find_node_designated_peer, which answers with the first NODES packet only; `lookup`
//!   is find_node, which collects every packet.
//!   TODO: https://github.com/sigp/discv5/issues/322 tracks the first-packet-only answer.
//!
//! discv5_sigp_node grind <anchor-node-id> <distance> <count> [first-key]
//!   Prints the smallest secret keys, counting from first-key, whose node IDs lie at the given
//!   log distance from the anchor.

use discv5::{ConfigBuilder, Discv5, Enr, Event, ListenConfig, NodeContact};
use enr::{CombinedKey, EnrKey, NodeId};
use std::{
    collections::HashMap,
    net::{SocketAddr, SocketAddrV4, SocketAddrV6},
    sync::Arc,
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, BufReader};

type Failure = Box<dyn std::error::Error + Send + Sync>;

#[tokio::main]
async fn main() -> Result<(), Failure> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("run") => run(&args[1..]).await,
        Some("grind") if args.len() == 4 || args.len() == 5 => grind(&args[1..]),
        _ => Err("usage: discv5_sigp_node run [--cl] [--lighthouse] <name>,<key>,<ip4>:<port>[,<ip6>:<port>]... | grind <anchor> <distance> <count> [first-key]".into()),
    }
}

fn id(node_id: &NodeId) -> String {
    hex::encode(node_id.raw())
}

fn secret_key(index: u64) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    bytes[24..].copy_from_slice(&index.to_be_bytes());
    bytes
}

fn log_distance(left: &[u8; 32], right: &[u8; 32]) -> u32 {
    for (index, (a, b)) in left.iter().zip(right).enumerate() {
        if a != b {
            return 256 - 8 * index as u32 - (a ^ b).leading_zeros();
        }
    }
    0
}

fn grind(args: &[String]) -> Result<(), Failure> {
    let anchor: [u8; 32] = hex::decode(&args[0])?
        .try_into()
        .map_err(|_| "anchor must be 32 bytes")?;
    let distance: u32 = args[1].parse()?;
    let count: usize = args[2].parse()?;
    let first: u64 = args.get(3).map_or(Ok(1), |text| text.parse())?;
    let mut found = 0;
    for index in first..first.saturating_add(1 << 20) {
        if found == count {
            break;
        }
        let mut bytes = secret_key(index);
        let key = CombinedKey::secp256k1_from_bytes(&mut bytes)?;
        let node_id = NodeId::from(key.public());
        if log_distance(&anchor, &node_id.raw()) == distance {
            println!("{} {}", hex::encode(secret_key(index)), id(&node_id));
            found += 1;
        }
    }
    if found != count {
        return Err("not enough keys in range".into());
    }
    Ok(())
}

async fn start(
    spec: &str,
    consensus_fields: bool,
    lighthouse: bool,
) -> Result<(String, Arc<Discv5>), Failure> {
    let parts: Vec<&str> = spec.split(',').collect();
    if parts.len() != 3 && parts.len() != 4 {
        return Err(format!("bad node spec: {spec}").into());
    }
    let name = parts[0].to_string();
    let mut secret = hex::decode(parts[1])?;
    let key = CombinedKey::secp256k1_from_bytes(&mut secret)?;
    let ip4: SocketAddrV4 = parts[2].parse()?;
    let ip6: Option<SocketAddrV6> = parts.get(3).map(|text| text.parse()).transpose()?;

    let mut builder = Enr::builder();
    builder.ip4(*ip4.ip()).udp4(ip4.port());
    if let Some(address) = ip6 {
        builder.ip6(*address.ip()).udp6(address.port());
    }
    if consensus_fields {
        // ENRForkID (fork digest, next fork version, next fork epoch), two attestation subnets,
        // no sync subnets, custody group count 4, next fork digest.
        let eth2 = hex::decode("6a95a1a906000000ffffffffffffffff")?;
        builder
            .tcp4(ip4.port())
            .add_value("quic", &ip4.port())
            .add_value("eth2", &eth2.as_slice())
            .add_value("attnets", &[0x03u8, 0, 0, 0, 0, 0, 0, 0].as_slice())
            .add_value("syncnets", &[0u8].as_slice())
            .add_value("cgc", &4u64)
            .add_value("nfd", &[0x6au8, 0x95, 0xa1, 0xa9].as_slice());
    }
    let record = builder.build(&key)?;

    let listen = match ip6 {
        None => ListenConfig::Ipv4 {
            ip: *ip4.ip(),
            port: ip4.port(),
        },
        Some(address) => ListenConfig::DualStack {
            ipv4: *ip4.ip(),
            ipv4_port: ip4.port(),
            ipv6: *address.ip(),
            ipv6_port: address.port(),
        },
    };
    let mut config = ConfigBuilder::new(listen);
    if lighthouse {
        // sigp/lighthouse 57c2abc13078, beacon_node/lighthouse_network/src/config.rs. The rate
        // limiter there equals the ConfigBuilder default.
        config
            .enable_packet_filter()
            .session_cache_capacity(5000)
            .request_timeout(Duration::from_secs(2))
            .query_peer_timeout(Duration::from_secs(2))
            .query_timeout(Duration::from_secs(30))
            .request_retries(1)
            .enr_peer_update_min(10)
            .query_parallelism(8)
            .ip_limit()
            .incoming_bucket_limit(8)
            .filter_max_bans_per_ip(Some(5))
            .filter_max_nodes_per_ip(Some(10))
            .ban_duration(Some(Duration::from_secs(3600)))
            .ping_interval(Duration::from_secs(300));
    }
    let mut node = Discv5::new(record, key, config.build())?;
    node.start()
        .await
        .map_err(|error| format!("{name}: {error:?}"))?;
    let node = Arc::new(node);

    let mut events = node
        .event_stream()
        .await
        .map_err(|error| format!("{name}: {error:?}"))?;
    let label = name.clone();
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                Event::Discovered(enr) => println!(
                    "event {label} discovered {} {}",
                    id(&enr.node_id()),
                    enr.to_base64()
                ),
                Event::NodeInserted { node_id, .. } => {
                    println!("event {label} inserted {}", id(&node_id))
                }
                Event::SessionEstablished(enr, address) => {
                    println!("event {label} session {} {address}", id(&enr.node_id()))
                }
                Event::SocketUpdated(address) => println!("event {label} socket_updated {address}"),
                Event::UnverifiableEnr {
                    node_id, socket, ..
                } => println!("event {label} unverifiable_enr {} {socket}", id(&node_id)),
                // Dropping the request sends the empty TALKRESP.
                Event::TalkRequest(request) => println!(
                    "event {label} talk_request {} {}",
                    id(request.node_id()),
                    hex::encode(request.protocol())
                ),
                _ => {}
            }
        }
    });
    println!(
        "enr {name} {} {}",
        id(&node.local_enr().node_id()),
        node.local_enr().to_base64()
    );
    Ok((name, node))
}

async fn run(args: &[String]) -> Result<(), Failure> {
    let flags = args.iter().take_while(|arg| arg.starts_with("--")).count();
    let (flags, specs) = args.split_at(flags);
    if specs.is_empty()
        || flags
            .iter()
            .any(|flag| flag != "--cl" && flag != "--lighthouse")
    {
        return Err("bad flag or no node spec".into());
    }
    let consensus_fields = flags.iter().any(|flag| flag == "--cl");
    let lighthouse = flags.iter().any(|flag| flag == "--lighthouse");
    let mut nodes = HashMap::new();
    for spec in specs {
        let (name, node) = start(spec, consensus_fields, lighthouse).await?;
        nodes.insert(name, node);
    }
    println!("ready lighthouse={lighthouse}");

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let mut words = line.split_whitespace().map(str::to_string);
        let (Some(tag), Some(name)) = (words.next(), words.next()) else {
            continue;
        };
        let Some(node) = nodes.get(&name).cloned() else {
            println!("{tag} err unknown node {name}");
            continue;
        };
        let words: Vec<String> = words.collect();
        tokio::spawn(async move {
            match command(&node, &words).await {
                Ok(answer) => println!("{tag} ok {answer}"),
                Err(error) => println!("{tag} err {error}"),
            }
        });
    }
    std::future::pending::<()>().await;
    Ok(())
}

fn list(records: &[Enr]) -> String {
    let mut text = format!("n={}", records.len());
    for record in records {
        text.push(' ');
        text.push_str(&record.to_base64());
    }
    text
}

async fn command(node: &Discv5, words: &[String]) -> Result<String, Failure> {
    let word = |index: usize| {
        words
            .get(index)
            .map(String::as_str)
            .ok_or("missing argument")
    };
    let record = |index: usize| -> Result<Enr, Failure> { Ok(word(index)?.parse::<Enr>()?) };
    match word(0)? {
        "add" => {
            node.add_enr(record(1)?)?;
            Ok(String::new())
        }
        "ping" => {
            let pong = node
                .send_ping(record(1)?)
                .await
                .map_err(|error| format!("{error:?}"))?;
            Ok(format!(
                "enr_seq={} recipient={}",
                pong.enr_seq,
                SocketAddr::new(pong.ip, pong.port)
            ))
        }
        "findnode" => {
            let distances = word(2)?
                .split(',')
                .map(str::parse)
                .collect::<Result<Vec<u64>, _>>()?;
            let records = node
                .find_node_designated_peer(record(1)?, distances)
                .await
                .map_err(|error| format!("{error:?}"))?;
            Ok(list(&records))
        }
        "lookup" => {
            let target = NodeId::parse(&hex::decode(word(1)?)?)?;
            let records = node
                .find_node(target)
                .await
                .map_err(|error| format!("{error:?}"))?;
            Ok(list(&records))
        }
        "talk" => {
            let contact = NodeContact::try_from_enr(record(1)?, node.ip_mode())
                .map_err(|_| "not contactable")?;
            let response = node
                .talk_req(
                    contact,
                    word(2)?.as_bytes().to_vec(),
                    hex::decode(word(3)?)?,
                )
                .await
                .map_err(|error| format!("{error:?}"))?;
            Ok(format!("response={}", hex::encode(response)))
        }
        "set" => {
            node.enr_insert(word(1)?, &hex::decode(word(2)?)?.as_slice())
                .map_err(|error| format!("{error:?}"))?;
            Ok(format!(
                "seq={} {}",
                node.local_enr().seq(),
                node.local_enr().to_base64()
            ))
        }
        "enr" => Ok(format!(
            "seq={} {}",
            node.local_enr().seq(),
            node.local_enr().to_base64()
        )),
        "table" => {
            let entries = node.table_entries();
            let mut text = format!("n={}", entries.len());
            for (node_id, enr, status) in entries {
                text.push_str(&format!(
                    " {}:{:?}:{:?}:seq={}",
                    id(&node_id),
                    status.state,
                    status.direction,
                    enr.seq()
                ));
            }
            Ok(text)
        }
        other => Err(format!("unknown command {other}").into()),
    }
}
