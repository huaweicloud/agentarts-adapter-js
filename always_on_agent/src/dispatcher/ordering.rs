//! 领取方在其存储事务内使用的顺序规则。每次调用只传一个目标，按 seq 升序。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Position {
    Ready,
    /// 过期的在途项须先恢复，即使位于曾被越过的普通消息之后。
    Recover,
    Backoff,
    WaitingForDependency,
    /// 可能已发送或租约仍有效。
    Blocked,
}
pub struct Candidate<T> {
    pub id: T,
    pub position: Position,
    pub urgent: bool,
}

pub fn eligible<T>(rows: impl IntoIterator<Item = Candidate<T>>) -> Option<T> {
    let mut bypass = false;
    let mut choice = None;
    let mut recovering = None;
    let mut stopped = false;
    // 合法的紧急越序会让在途项出现在队列中间，必须检查整个目标。
    for row in rows {
        match row.position {
            Position::Blocked => return None,
            Position::Recover => {
                if recovering.is_some() {
                    return None;
                }
                recovering = Some(row.id);
            }
            _ if stopped => continue,
            Position::WaitingForDependency if bypass && !row.urgent => continue,
            Position::WaitingForDependency => stopped = true,
            Position::Ready if !bypass || row.urgent => {
                choice = Some(row.id);
                stopped = true
            }
            Position::Backoff if row.urgent => stopped = true,
            Position::Backoff => bypass = true,
            Position::Ready => {}
        }
    }
    recovering.or(choice)
}
