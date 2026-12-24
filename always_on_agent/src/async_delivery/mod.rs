//! Handler 与 Dispatcher 需要的可靠交付接口。与单语句队列通过显式边界对接。
pub mod inbox;
pub mod outbox;
pub mod team;
pub mod worker;
