use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn probe_signal() -> usize {
    std::mem::size_of::<libsignal_protocol::IdentityKeyPair>()
}
