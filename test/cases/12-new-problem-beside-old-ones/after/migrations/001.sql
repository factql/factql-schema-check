CREATE TABLE cust (id int, nm text, sts int, amt numeric);
CREATE TABLE cust_old (id int, nm text, sts int, amt numeric);
CREATE TABLE payments (id int primary key, cust_id int, paid_on date, booked_on date, fee integer, type int);
