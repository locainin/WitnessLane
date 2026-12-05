// Wraps values used in supported Rust equality checks
// Records the result of the comparison at its source site
// Keeps the original values available for normal assertion output

use std::ffi::CStr;
use std::fmt;

// Preserve the assertion's one comparison and normal debug output
pub struct Value<'a, T: ?Sized> {
    value: &'a T,
    site: &'static CStr,
}

impl<'a, T: ?Sized> Value<'a, T> {
    pub fn new(value: &'a T, site: &'static CStr) -> Self {
        Self { value, site }
    }
}

impl<T: ?Sized + fmt::Debug> fmt::Debug for Value<'_, T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.value.fmt(formatter)
    }
}

impl<T: ?Sized, U: ?Sized> PartialEq<Value<'_, U>> for Value<'_, T>
where
    T: PartialEq<U>,
{
    fn eq(&self, other: &Value<'_, U>) -> bool {
        let equal = self.value.eq(other.value);
        ::witness_runtime::check(self.site, u32::from(equal), 1);
        equal
    }
}
